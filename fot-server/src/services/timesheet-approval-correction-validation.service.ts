import { query } from '../config/postgres.js';
import {
  listEmployeeMembershipsForDepartmentPeriod,
  buildMembershipWindowMap,
  isWithinMembershipWindow,
  type IMembershipWindow,
} from './timesheet-department-assignments.service.js';
import { getOffDatesByEmployee } from './timesheet-approval-weekend-check.service.js';
import { computeMandatoryExemptions } from './timesheet-mandatory-weekend.service.js';
import { listPendingWorkRequestDays, type IPendingScope } from './timesheet-pending-decisions.service.js';
import type { ITimesheetDateRange } from './timesheet-range.service.js';

// Заявления на отпуск/за свой счёт файл-подтверждение не требуют и подачу табеля
// не блокируют. Список пуст — leave-ветка проверки фактически отключена (остаётся
// только проверка работы в выходной без корректировки).
const ATTACHMENT_REQUIRED_LEAVE_TYPES = [] as const;

/**
 * Короткий проход в выходной: сырой итог СКУД меньше получаса — для вкладки «Выходные» это тоже «без часов»
 * (Бегас 03.10.2026: вход 08:59, выход 09:25, обратно без карты — 24 мин, в табеле 0 ч). Только при
 * includePassWithoutHours: подача табеля считает такой день субботой с часами, как раньше.
 */
const SHORT_PASS_MINUTES = 30;

export type MissingDayKind = 'leave_request' | 'weekend_no_correction';

export interface IMissingDay {
  date: string;
  employee_id: number;
  employee_name: string | null;
  kind: MissingDayKind;
  reason: string;
  /** Только weekend_no_correction: проход без часов (или короче получаса) — для подсказки «проставьте часы». */
  without_hours?: boolean;
}

export type ICorrectionValidationResult =
  | { ok: true }
  | { ok: false; missing: IMissingDay[] };

const LEAVE_TYPE_LABELS_RU: Record<string, string> = {
  vacation: 'Отпуск',
};

interface IAdjustmentDateRow {
  employee_id: number;
  work_date: string;
}

interface ILeaveRow {
  id: number;
  employee_id: number;
  request_type: string;
  start_date: string;
  end_date: string;
  correction_date: string | null;
}

export type ICorrectionValidationScope = IPendingScope;

export interface ICorrectionValidationOptions {
  /**
   * Вход по СКУД в выходной без часов (проход без пары: is_present, минут нет) — тоже «выход без корректировки».
   * Только вкладка «Выходные»: кадрам надо проставить часы. Подача табеля опцию не передаёт и такие дни не блокирует.
   * Короткий проход (сырой итог СКУД меньше SHORT_PASS_MINUTES) — тоже «без часов». В квоту плановых суббот такие
   * дни не идут: её занимают субботы с часами.
   */
  includePassWithoutHours?: boolean;
}

/**
 * Дни, требующие оформления:
 * 1) approved leave_requests из ATTACHMENT_REQUIRED_LEAVE_TYPES без файла-подтверждения — блокируют подачу табеля;
 * 2) работа в выходной по СКУД, для которой не создана корректировка и не подано заявление «Работа в выходной»
 *    (weekend_no_correction) — рамки «Нужна корректировка» и вкладка «Выходные». Подачу табеля такие дни не
 *    блокируют (решение 04.12.2026): в 1С и зарплате они 0 ч, оформить их можно и в поданном табеле.
 *
 * Несогласованные выходные (pending-дни у согласующего, заявления на 1-м этапе) подаче
 * НЕ мешают: их решают и в поданном табеле (статус «Ждёт согласования выходных»), а
 * HR-утверждение до решения закрыто (countPendingDecisionsForApproval).
 *
 * Исключение: СКУД-активность в первые N обязательных суббот/воскресений
 * (expected_saturdays_per_month / expected_sundays_per_month) без корректировки
 * НЕ блокирует подачу.
 */
export async function validateCorrectionAttachments(
  scope: ICorrectionValidationScope,
  range: ITimesheetDateRange,
  options: ICorrectionValidationOptions = {},
): Promise<ICorrectionValidationResult> {
  // Окно членства в отделе по сотруднику: переведённый/уволенный числится в отделе
  // только с joined_date (вкл.) до transferred_out_date (искл.). Его СКУД-выход в
  // выходной ПОСЛЕ перевода (присутствие уже на другом объекте) не должен требовать
  // корректировку в этом отделе. Зеркалит логику checkWeekendWorkRequirement.
  const membershipWindow = new Map<number, IMembershipWindow>();
  let employeeIds: number[];
  if (scope.kind === 'department') {
    const memberships = await listEmployeeMembershipsForDepartmentPeriod(
      scope.departmentId,
      range.startDate,
      range.endDate,
    );
    employeeIds = memberships.map(m => m.employee_id);
    for (const [id, w] of buildMembershipWindowMap(memberships)) membershipWindow.set(id, w);
  } else {
    employeeIds = [...new Set(scope.employeeIds)].filter((id): id is number => Number.isInteger(id) && id > 0);
  }
  if (employeeIds.length === 0) {
    return { ok: true };
  }

  // Путь по employeeIds (подача «по людям») окна не имеет — там фильтр не применяем.
  const isWithinMembership = (empId: number, iso: string): boolean =>
    isWithinMembershipWindow(membershipWindow.get(empId), iso, 'always');

  const adjustments = await query<IAdjustmentDateRow>(
    `SELECT employee_id, work_date
       FROM attendance_adjustments
      WHERE employee_id = ANY($1::int[])
        AND work_date >= $2
        AND work_date <= $3`,
    [employeeIds, range.startDate, range.endDate],
  );

  const leaves = await query<ILeaveRow>(
    `SELECT id, employee_id, request_type, start_date, end_date, correction_date
       FROM leave_requests
      WHERE employee_id = ANY($1::int[])
        AND status = 'approved'
        AND request_type = ANY($2::text[])
        AND start_date <= $3
        AND end_date >= $4`,
    [employeeIds, [...ATTACHMENT_REQUIRED_LEAVE_TYPES], range.endDate, range.startDate],
  );

  const leaveIdSet = new Set(leaves.map(l => String(l.id)));
  const linkedLeaveIds = new Set<string>();

  if (leaveIdSet.size > 0) {
    const linkRows = await query<{ entity_id: string }>(
      `SELECT entity_id
         FROM document_links
        WHERE entity_type = 'leave_request'
          AND entity_id = ANY($1::text[])`,
      [[...leaveIdSet]],
    );
    for (const row of linkRows) {
      linkedLeaveIds.add(String(row.entity_id));
    }
  }

  const offByEmployee = await getOffDatesByEmployee(employeeIds, range.startDate, range.endDate);
  const adjustmentByEmployeeDate = new Set<string>();
  for (const adj of adjustments) {
    adjustmentByEmployeeDate.add(`${adj.employee_id}|${adj.work_date}`);
  }

  let anyOff = false;
  for (const set of offByEmployee.values()) {
    if (set.size > 0) { anyOff = true; break; }
  }

  // Все выходные со СКУД: корректировки, заявления, имена и результат. В квоту — только дни с минутами
  // (с опцией — не меньше SHORT_PASS_MINUTES: короткий проход квоту не занимает).
  const weekendSkudRows: Array<{ employee_id: number; date: string }> = [];
  const passWithoutHours = new Set<string>();
  if (anyOff) {
    const skudRows = await query<{ employee_id: number; date: string; total_minutes: number | null }>(
      `SELECT employee_id, date::text AS date, total_minutes
         FROM skud_daily_summary
        WHERE employee_id = ANY($1::int[])
          AND date >= $2::date
          AND date <= $3::date
          AND (total_minutes > 0
               OR ($4::boolean AND is_present = true AND COALESCE(total_minutes, 0) = 0))
        ORDER BY date ASC`,
      [employeeIds, range.startDate, range.endDate, options.includePassWithoutHours === true],
    );
    for (const row of skudRows) {
      const employeeId = Number(row.employee_id);
      const date = String(row.date).slice(0, 10);
      if (offByEmployee.get(employeeId)?.has(date) !== true || !isWithinMembership(employeeId, date)) continue;
      weekendSkudRows.push({ employee_id: employeeId, date });
      const minutes = Number(row.total_minutes) || 0;
      const isShortPass = options.includePassWithoutHours === true && minutes < SHORT_PASS_MINUTES;
      if (minutes <= 0 || isShortPass) passWithoutHours.add(`${employeeId}|${date}`);
    }
  }

  const mandatoryExemptions = await computeMandatoryExemptions(
    weekendSkudRows.filter(row => !passWithoutHours.has(`${row.employee_id}|${row.date}`)),
    adjustmentByEmployeeDate,
  );

  // Заявление «Работа в выходной» на 1-м этапе ещё без строк в табеле, но выход оформлен:
  // корректировку для него не требуем — день попадёт в «Ждёт согласования выходных».
  const requestedWorkDays = new Set<string>();
  if (weekendSkudRows.length > 0) {
    const requestDays = await listPendingWorkRequestDays(
      [...new Set(weekendSkudRows.map(row => row.employee_id))], range,
    );
    for (const day of requestDays) requestedWorkDays.add(`${day.employee_id}|${day.work_date}`);
  }

  const referencedEmployeeIds = new Set<number>();
  for (const lr of leaves) referencedEmployeeIds.add(lr.employee_id);
  for (const row of weekendSkudRows) referencedEmployeeIds.add(row.employee_id);

  let nameMap = new Map<number, string | null>();
  if (referencedEmployeeIds.size > 0) {
    const empRows = await query<{ id: number; full_name: string | null }>(
      'SELECT id, full_name FROM employees WHERE id = ANY($1::int[])',
      [[...referencedEmployeeIds]],
    );
    nameMap = new Map(empRows.map(row => [Number(row.id), row.full_name ?? null]));
  }

  const missing: IMissingDay[] = [];

  for (const lr of leaves) {
    if (linkedLeaveIds.has(String(lr.id))) continue;
    const typeLabel = LEAVE_TYPE_LABELS_RU[lr.request_type] ?? lr.request_type;
    const refDate = lr.correction_date ?? lr.start_date;
    missing.push({
      date: refDate,
      employee_id: lr.employee_id,
      employee_name: nameMap.get(lr.employee_id) ?? null,
      kind: 'leave_request',
      reason: `Заявление «${typeLabel}» без файла-подтверждения`,
    });
  }

  for (const row of weekendSkudRows) {
    const key = `${row.employee_id}|${row.date}`;
    if (adjustmentByEmployeeDate.has(key)) continue;
    if (mandatoryExemptions.has(key)) continue;
    if (requestedWorkDays.has(key)) continue;
    missing.push({
      date: row.date,
      employee_id: row.employee_id,
      employee_name: nameMap.get(row.employee_id) ?? null,
      kind: 'weekend_no_correction',
      reason: passWithoutHours.has(key)
        ? 'Проход в выходной без часов — создайте корректировку'
        : 'Работа в выходной без корректировки — создайте корректировку',
      without_hours: passWithoutHours.has(key),
    });
  }

  if (missing.length === 0) {
    return { ok: true };
  }

  missing.sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    const nameA = a.employee_name ?? '';
    const nameB = b.employee_name ?? '';
    return nameA.localeCompare(nameB, 'ru');
  });

  return { ok: false, missing };
}
