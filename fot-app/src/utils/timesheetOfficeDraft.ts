import type { ITimesheetOfficePeriod, ITimesheetOfficeUpdate, TimesheetOfficeAssignment } from '../services/adminService';
import type { ITimesheetOfficePeriodChoice } from './timesheetOfficePeriod';

/** Несохранённые отметки окна «Режим табелирования»: желаемое состояние, а не действия. */
export interface ITimesheetOfficeDraft {
  /** «Офис» выбранному отделу; undefined — не трогали. */
  department?: boolean;
  /** Личное назначение по сотрудникам: «Офис», объект или null — снять; нет ключа — не трогали. */
  employees: ReadonlyMap<number, TimesheetOfficeAssignment>;
  /** «По графику» по сотрудникам (миграция 358); нет ключа — не трогали. */
  schedule?: ReadonlyMap<number, boolean>;
}

export interface ITimesheetOfficeDraftRow {
  id: number;
  /** Личное назначение по данным сервера. */
  personal_assignment: TimesheetOfficeAssignment;
  /** «По графику» по данным сервера (есть только у строки вкладки «Сотрудник»). */
  schedule_based?: boolean;
}

export interface ITimesheetOfficeDraftSource {
  /** Выбранный отдел (вкладка «Отдел»); null — вкладка «Сотрудник». */
  departmentId: string | null;
  /** «Офис» отдела по данным сервера. */
  departmentOffice: boolean;
  rows: readonly ITimesheetOfficeDraftRow[];
  /**
   * Период открытого назначения (392): «Офиса» отдела на вкладке «Отдел», личного назначения
   * на вкладке «Сотрудник»; null — назначения или периода нет.
   */
  period?: ITimesheetOfficePeriod | null;
}

export const EMPTY_TIMESHEET_OFFICE_DRAFT: ITimesheetOfficeDraft = { employees: new Map() };

/** «Офис» отделу с учётом отметки в шапке. */
export const draftDepartmentOffice = (draft: ITimesheetOfficeDraft, source: ITimesheetOfficeDraftSource): boolean =>
  source.departmentId !== null && (draft.department ?? source.departmentOffice);

/** Назначение строки: отметка, иначе состояние сервера. */
export const draftAssignment = (row: ITimesheetOfficeDraftRow, draft: ITimesheetOfficeDraft): TimesheetOfficeAssignment =>
  draft.employees.has(row.id) ? draft.employees.get(row.id) ?? null : row.personal_assignment;

/** «По графику» строки: отметка, иначе состояние сервера. */
export const draftScheduleBased = (row: ITimesheetOfficeDraftRow, draft: ITimesheetOfficeDraft): boolean =>
  draft.schedule?.get(row.id) ?? row.schedule_based === true;

/**
 * Галочка «Офис» строки: личный «Офис», а без личного назначения — «Офис» отдела. Назначенный
 * лично объект главнее отдела — у такой строки галочки нет.
 */
export const isTimesheetOfficeRowChecked = (
  row: ITimesheetOfficeDraftRow,
  draft: ITimesheetOfficeDraft,
  source: ITimesheetOfficeDraftSource,
): boolean => {
  const assignment = draftAssignment(row, draft);
  return assignment === 'office' || (assignment === null && draftDepartmentOffice(draft, source));
};

/**
 * Клик по «Офис» строки (вкладка «Отдел»): поставить «Офис»; снять — вернуть то, что было на
 * сервере (назначенный объект остаётся, личный «Офис» снимается).
 */
export const toggledOfficeAssignment = (
  row: ITimesheetOfficeDraftRow,
  draft: ITimesheetOfficeDraft,
): TimesheetOfficeAssignment => {
  if (draftAssignment(row, draft) !== 'office') return 'office';
  return row.personal_assignment === 'office' ? null : row.personal_assignment;
};

/**
 * Период открытого назначения, пока отметки его не меняют, — его показывают поля «с/по»; иначе
 * (новое назначение, снятие) — null, поля по умолчанию.
 */
export const draftSubjectPeriod = (
  draft: ITimesheetOfficeDraft,
  source: ITimesheetOfficeDraftSource,
): ITimesheetOfficePeriod | null => {
  if (!source.period) return null;
  if (source.departmentId !== null) return draftDepartmentOffice(draft, source) && source.departmentOffice ? source.period : null;
  const row = source.rows[0];
  return row && draftAssignment(row, draft) === row.personal_assignment ? source.period : null;
};

/** Поля «с/по» меняли: начало выбрано или конец не равен сохранённому. */
export const isTimesheetOfficePeriodTouched = (
  choice: ITimesheetOfficePeriodChoice | undefined,
  stored: ITimesheetOfficePeriod | null,
): boolean => !!choice && (choice.from !== null || (choice.to !== undefined && choice.to !== (stored?.valid_to ?? null)));

/**
 * Запрос «Сохранить»: разница отметок с сервером, «Офис» и «По графику» — одним запросом. Пока отделу ставится (или остаётся) «Офис»,
 * строки вкладки «Отдел» заблокированы и личные отметки не отправляются; назначения лично
 * правило отдела и так не трогает. null — сохранять нечего.
 */
export const buildTimesheetOfficePayload = (
  draft: ITimesheetOfficeDraft,
  source: ITimesheetOfficeDraftSource,
  periodChoice?: ITimesheetOfficePeriodChoice,
): ITimesheetOfficeUpdate | null => {
  const payload: ITimesheetOfficeUpdate = {};
  if (source.departmentId !== null && draft.department !== undefined && draft.department !== source.departmentOffice) {
    payload.departments = draft.department ? { add: [source.departmentId] } : { remove: [source.departmentId] };
  }
  if (!draftDepartmentOffice(draft, source)) {
    const add: number[] = [];
    const remove: number[] = [];
    const objects: Array<{ id: number; object_id: string }> = [];
    for (const row of source.rows) {
      if (!draft.employees.has(row.id)) continue;
      const wanted = draftAssignment(row, draft);
      if (wanted === row.personal_assignment) continue;
      if (wanted === 'office') add.push(row.id);
      else if (wanted === null) remove.push(row.id);
      else objects.push({ id: row.id, object_id: wanted });
    }
    if (add.length > 0 || remove.length > 0 || objects.length > 0) {
      payload.employees = {
        ...(add.length > 0 ? { add } : {}),
        ...(remove.length > 0 ? { remove } : {}),
        ...(objects.length > 0 ? { objects } : {}),
      };
    }
  }
  // «По графику» не зависит от «Офиса» отдела — уходит тем же запросом.
  const scheduleAdd: number[] = [];
  const scheduleRemove: number[] = [];
  for (const row of source.rows) {
    if (!draft.schedule?.has(row.id)) continue;
    const wanted = draftScheduleBased(row, draft);
    if (wanted === (row.schedule_based === true)) continue;
    (wanted ? scheduleAdd : scheduleRemove).push(row.id);
  }
  if (scheduleAdd.length > 0 || scheduleRemove.length > 0) {
    payload.schedule = {
      ...(scheduleAdd.length > 0 ? { add: scheduleAdd } : {}),
      ...(scheduleRemove.length > 0 ? { remove: scheduleRemove } : {}),
    };
  }
  applyPeriodChoice(payload, draft, source, periodChoice);
  return payload.departments || payload.employees || payload.schedule ? payload : null;
};

const hasAssignments = (payload: ITimesheetOfficeUpdate): boolean =>
  (payload.departments?.add?.length ?? 0) + (payload.employees?.add?.length ?? 0)
    + (payload.employees?.objects?.length ?? 0) > 0;

/**
 * Период (392) — только если поля «с/по» меняли: назначениям этого сохранения, а без них —
 * открытому назначению (отдел с «Офисом» или назначение сотрудника): оно уходит повтором с
 * новым периодом. Остальным отмеченным период не переписывается.
 */
const applyPeriodChoice = (
  payload: ITimesheetOfficeUpdate,
  draft: ITimesheetOfficeDraft,
  source: ITimesheetOfficeDraftSource,
  choice: ITimesheetOfficePeriodChoice | undefined,
): void => {
  const stored = draftSubjectPeriod(draft, source);
  if (!choice || !isTimesheetOfficePeriodTouched(choice, stored)) return;
  if (!hasAssignments(payload) && stored) {
    if (source.departmentId !== null) {
      payload.departments = { ...payload.departments, add: [source.departmentId] };
    } else {
      const row = source.rows[0];
      if (row?.personal_assignment === 'office') payload.employees = { ...payload.employees, add: [row.id] };
      else if (row?.personal_assignment) {
        payload.employees = { ...payload.employees, objects: [{ id: row.id, object_id: row.personal_assignment }] };
      }
    }
  }
  if (!hasAssignments(payload)) return;
  payload.period = {
    from: choice.from,
    to: choice.to !== undefined ? choice.to : (stored?.valid_to ?? null),
  };
};
