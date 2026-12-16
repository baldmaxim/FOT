/**
 * Перевод «подрядчик → штат» встаёт на дату приёма (решение 16.12.2026, Грачев 3211).
 *
 * Кадровик переносит карточку в Sigur из «Подрядных организаций» в штатный отдел, синк записывает перевод днём,
 * когда его заметил, а дату приёма кадровик ставит потом — чуть раньше этого дня. Дата приёма назначения не
 * двигает, и день приёма оставался у подрядчика. После правки даты приёма в карточке перевод синка сдвигается
 * на неё назад (не больше чем на MAX_SHIFT_DAYS дней).
 *
 * Обратный порядок (сначала дата приёма у подрядчика, потом перенос) не автоматизирован: подтверждённого начала
 * подрядного периода в БД нет — правят в «Переводах и исключениях».
 *
 * Сдвиг только когда всё однозначно: открыто одно назначение, его записал синк, стык с подрядным назначением
 * ровно накануне, дату перевода руками не правили, табель за сдвигаемые дни не закрыт. Иначе — ничего.
 * Функция не бросает: дата приёма сохраняется в любом случае.
 */
import type { PoolClient } from 'pg';
import { withTransaction } from '../config/postgres.js';
import { getContractorRootId } from '../config/contractor.js';
import { settingsService } from './settings.service.js';
import { findApprovalLockForMembershipChange, lockTimesheetMonthsOnClient } from './timesheet-lock.service.js';
import { applyTransferUpdateTx } from './timesheet-transfers.service.js';
import { formatDateShift } from './timesheet-department-assignments.service.js';

/** change_reason перевода, записанного синком Sigur (sigur-sync-employees.service.ts). */
const SIGUR_SYNC_REASON = 'Синхронизация Sigur';
/** Источник в аудите UPDATE_TRANSFER для сдвига по дате приёма — его автоматика правкой «руками» не считает. */
export const HIRE_DATE_TRANSFER_SOURCE = 'hire_date';
const MAX_SHIFT_DAYS = 31;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type TContractorHireShift =
  | {
    status: 'moved';
    assignmentNewId: string;
    assignmentOldId: string;
    fromDepartmentId: string;
    toDepartmentId: string;
    previousEffectiveFrom: string;
    effectiveFrom: string;
  }
  | { status: 'locked'; lock: { start_date: string; end_date: string; status: string } }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string };

const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

const skipped = (reason: string): TContractorHireShift => ({ status: 'skipped', reason });

const alignTx = async (
  client: PoolClient,
  employeeId: number,
  hireDate: string,
  contractorRootId: string,
  userId: string | null,
): Promise<TContractorHireShift> => {
  // Тот же лок строки, что берёт changeDepartment: перевод синка и правка карточки идут по очереди.
  const emp = (await client.query<{ hire_date: string | null }>(
    'SELECT hire_date::text AS hire_date FROM employees WHERE id = $1 FOR UPDATE',
    [employeeId],
  )).rows[0];
  if (!emp) return skipped('no_employee');
  if (emp.hire_date !== hireDate) return skipped('hire_date_changed');

  const open = (await client.query<{
    id: string; org_department_id: string | null; effective_from: string; change_reason: string | null;
  }>(
    `SELECT id::text AS id, org_department_id::text AS org_department_id,
            effective_from::text AS effective_from, change_reason
       FROM employee_assignments
      WHERE employee_id = $1 AND effective_to IS NULL AND is_primary IS DISTINCT FROM false`,
    [employeeId],
  )).rows;
  if (open.length !== 1) return skipped('open_assignments');
  const current = open[0];
  if (current.change_reason !== SIGUR_SYNC_REASON) return skipped('not_sync_transfer');
  if (!current.org_department_id) return skipped('no_department');

  const transferDate = current.effective_from;
  if (hireDate === transferDate) return skipped('already_aligned');
  if (hireDate > transferDate) return skipped('hire_after_transfer');
  if (daysBetween(hireDate, transferDate) > MAX_SHIFT_DAYS) return skipped('too_far');

  const dayBefore = formatDateShift(transferDate, -1);
  const adjacent = (await client.query<{ id: string; org_department_id: string | null; effective_from: string }>(
    `SELECT id::text AS id, org_department_id::text AS org_department_id, effective_from::text AS effective_from
       FROM employee_assignments
      WHERE employee_id = $1 AND effective_to = $2::date AND id <> $3::uuid`,
    [employeeId, dayBefore, current.id],
  )).rows;
  if (adjacent.length !== 1) return skipped('no_adjacent');
  const previous = adjacent[0];
  if (!previous.org_department_id) return skipped('no_department');
  if (hireDate <= previous.effective_from) return skipped('before_contractor_start');

  const scope = (await client.query<{ from_contractor: boolean; to_contractor: boolean }>(
    `WITH contractor AS (SELECT id FROM public.get_descendant_department_ids(ARRAY[$3]::uuid[]))
     SELECT $1::uuid IN (SELECT id FROM contractor) AS from_contractor,
            $2::uuid IN (SELECT id FROM contractor) AS to_contractor`,
    [previous.org_department_id, current.org_department_id, contractorRootId],
  )).rows[0];
  if (!scope?.from_contractor || scope.to_contractor) return skipped('not_contractor_exit');

  // Дату перевода уже правили в «Переводах и исключениях» — выбранное человеком не перебиваем.
  const manualEdit = (await client.query(
    `SELECT 1 FROM audit_logs
      WHERE entity_type = 'employee' AND entity_id = $1 AND action = 'UPDATE_TRANSFER'
        AND details->>'assignment_new_id' = $2
        AND COALESCE(details->>'source', '') <> $3
      LIMIT 1`,
    [String(employeeId), current.id, HIRE_DATE_TRANSFER_SOURCE],
  )).rowCount ?? 0;
  if (manualEdit > 0) return skipped('manual_edit');

  // Закрытый табель с даты приёма и дальше — не трогаем: так же проверяет правку даты перевода экран
  // «Переводы и исключения» (findMembershipLockForDateChange), автоматика не мягче ручной правки.
  await lockTimesheetMonthsOnClient(client, [
    { employeeId, workDate: hireDate },
    { employeeId, workDate: dayBefore },
  ]);
  const lock = await findApprovalLockForMembershipChange(
    {
      employeeId,
      departmentIds: [current.org_department_id, previous.org_department_id],
      fromDate: hireDate,
    },
    client,
  );
  if (lock) {
    return { status: 'locked', lock: { start_date: lock.start_date, end_date: lock.end_date, status: lock.status } };
  }

  await applyTransferUpdateTx(
    client,
    { oldId: previous.id, newId: current.id, employeeId },
    { effectiveFrom: hireDate },
    userId,
  );

  return {
    status: 'moved',
    assignmentNewId: current.id,
    assignmentOldId: previous.id,
    fromDepartmentId: previous.org_department_id,
    toDepartmentId: current.org_department_id,
    previousEffectiveFrom: transferDate,
    effectiveFrom: hireDate,
  };
};

/** Сдвигает перевод синка «подрядчик → штат» на только что сохранённую дату приёма, если это однозначно. */
export const alignContractorTransferToHireDate = async (
  employeeId: number,
  hireDate: string | null | undefined,
  userId: string | null,
): Promise<TContractorHireShift> => {
  try {
    if (!hireDate || !ISO_DATE.test(hireDate)) return skipped('no_hire_date');
    const { freezeHistory } = await settingsService.getEmployeeTransferConfig();
    if (freezeHistory) return skipped('freeze_history');
    const contractorRootId = await getContractorRootId();
    if (!contractorRootId) return skipped('no_contractor_root');
    return await withTransaction((client) => alignTx(client, employeeId, hireDate, contractorRootId, userId));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error('[contractor-hire-transfer] сдвиг перевода на дату приёма не выполнен', { employeeId, hireDate, error });
    return { status: 'failed', error };
  }
};
