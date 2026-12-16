// Отправка табелей уволенных в 1С (миграция 415). «Отправить» фиксирует табель уволенного как редакцию — 1С забирает
// её сама (GET /api/public/v1/dismissal-timesheets) и подтверждает ACK.
//
// Каждый день — ровно один раз. Порция сотрудников — одна транзакция под локами (сотрудник × месяц), у каждого
// сотрудника своя точка сохранения:
//   1. собрать редакцию тем же кодом, что предпросмотр; отказ (перевод между организациями, повреждён режим
//      табелирования, скоуп) — не пишется ничего;
//   2. убрать сотрудника из последних утверждённых редакций подач месяца, где его дни ещё есть
//      (rebuildVersionWithoutEmployees только с его id). Подача открыта, пересчитывается или держит его дни и до,
//      и после конца табеля уволенного — отказ с причиной;
//   3. записать редакцию с depends_on — какие подачи и с какой редакции на какую изменены. Без изменений (оба хеша
//      прежние и подачи не тронуты) — «без изменений», новой редакции нет.

import type { PoolClient } from 'pg';
import { withTimesheetSnapshotTransaction } from './timesheet-snapshot-tx.js';
import { rebuildVersionWithoutEmployees, type IVersionApproval } from './timesheet-version.service.js';
import {
  buildDismissalTimesheets,
  type IBuiltDismissalTimesheet,
  type IDismissalBuildContext,
} from './timesheet-dismissal-1c.build.js';
import {
  isDismissalApiReady,
  isMonthSendable,
  listDismissalCandidates,
  loadDismissalBuildContext,
  loadFileExportMarks,
  type IDismissalCandidate,
} from './timesheet-dismissal-1c.service.js';

/** Бюджет одного запроса: остальных фронт досылает следующим (remaining_ids), как «Закрыть месяц». */
const SEND_BUDGET_MS = 20_000;
/** Сотрудников в одной транзакции: сборка порции ≈ 4–5 с на проде (одного — ≈ 3,5 с, почти всё — общий прогон). */
const SEND_CHUNK_SIZE = 25;

export class DismissalSendError extends Error {
  constructor(readonly status: number, message: string, readonly code: string) {
    super(message);
    this.name = 'DismissalSendError';
  }
}

/** Подача, из которой убрали сотрудника: 1С применяет её новую редакцию вместе с табелем уволенного. */
export interface IDismissalDependency {
  approval_id: number;
  department_id: string | null;
  start_date: string;
  end_date: string;
  from_revision: number;
  to_revision: number;
}

export type DismissalSendOutcome =
  | { employee_id: number; result: 'sent'; dismissal_id: number; revision: number; depends_on: IDismissalDependency[] }
  | { employee_id: number; result: 'unchanged'; dismissal_id: number; revision: number }
  | { employee_id: number; result: 'skipped'; reason: string };

export interface IDismissalSendResult {
  results: DismissalSendOutcome[];
  /** Не успели в бюджет запроса — отправить следующим запросом. */
  remaining_ids: number[];
}

interface IApprovalOverlapRow {
  id: number;
  department_id: string | null;
  department_name: string | null;
  manager_employee_id: number | null;
  start_date: string;
  end_date: string;
  status: string;
  unlocked_at: string | null;
  version_dirty_at: string | null;
  revision: number;
  days: string[];
}

const formatRu = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;

class SkipError extends Error {}

/** Последние редакции подач месяца, где у сотрудника есть дни. Утверждённые — под FOR UPDATE. */
async function loadOverlappingApprovals(
  client: PoolClient,
  employeeId: number,
  monthStart: string,
  monthEnd: string,
): Promise<IApprovalOverlapRow[]> {
  const rows = (await client.query<IApprovalOverlapRow>(
    `SELECT a.id, a.department_id::text AS department_id, d.name AS department_name, a.manager_employee_id,
            a.start_date::text AS start_date, a.end_date::text AS end_date, a.status,
            a.unlocked_at::text AS unlocked_at, a.version_dirty_at::text AS version_dirty_at,
            v.revision,
            ARRAY(SELECT jsonb_object_keys(COALESCE(emp -> 'days', '{}'::jsonb))) AS days
       FROM timesheet_approvals a
       LEFT JOIN org_departments d ON d.id = a.department_id
       JOIN LATERAL (
         SELECT tv.revision, tv.payload FROM timesheet_versions tv
          WHERE tv.approval_id = a.id ORDER BY tv.revision DESC LIMIT 1
       ) v ON true
       JOIN LATERAL (
         SELECT e AS emp FROM jsonb_array_elements(v.payload -> 'employees') e
          WHERE (e -> 'identity' ->> 'employee_id')::bigint = $1
          LIMIT 1
       ) x ON true
      WHERE a.status = 'approved'
        AND a.start_date <= $3::date AND a.end_date >= $2::date
      ORDER BY a.id`,
    [employeeId, monthStart, monthEnd],
  )).rows;
  if (rows.length > 0) {
    await client.query('SELECT id FROM timesheet_approvals WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [rows.map(row => row.id)]);
  }
  return rows;
}

/** Убирает сотрудника из подач с его днями внутри табеля уволенного. Отказ — SkipError с причиной. */
async function detachFromDepartmentVersions(
  client: PoolClient,
  employeeId: number,
  built: IBuiltDismissalTimesheet,
): Promise<IDismissalDependency[]> {
  const { start_date: from, end_date: to } = built.payload;
  const monthEnd = `${from.slice(0, 8)}${new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)), 0)).getUTCDate()}`;
  const approvals = await loadOverlappingApprovals(client, employeeId, from, monthEnd);
  const dependencies: IDismissalDependency[] = [];
  for (const approval of approvals) {
    const inside = approval.days.filter(date => date >= from && date <= to);
    if (inside.length === 0) continue;
    const label = `«${approval.department_name ?? 'личный табель'}» ${formatRu(approval.start_date)}–${formatRu(approval.end_date)}`;
    if (approval.unlocked_at) throw new SkipError(`Табель отдела ${label} открыт для правок — закройте его и отправьте снова`);
    if (approval.version_dirty_at) throw new SkipError(`Табель отдела ${label} пересчитывается — отправьте позже`);
    if (inside.length !== approval.days.length) {
      throw new SkipError(`В табеле отдела ${label} есть его дни после ${formatRu(to)} — проверьте табель отдела`);
    }
    const versionApproval: IVersionApproval = {
      id: Number(approval.id),
      department_id: approval.department_id,
      manager_employee_id: approval.manager_employee_id != null ? Number(approval.manager_employee_id) : null,
      start_date: approval.start_date,
      end_date: approval.end_date,
      status: approval.status,
    };
    const rebuilt = await rebuildVersionWithoutEmployees(client, versionApproval, new Set([employeeId]));
    if (!rebuilt.created || rebuilt.revision == null) continue;
    dependencies.push({
      approval_id: versionApproval.id,
      department_id: approval.department_id,
      start_date: approval.start_date,
      end_date: approval.end_date,
      from_revision: Number(approval.revision),
      to_revision: rebuilt.revision,
    });
  }
  return dependencies;
}

/** Запись одного сотрудника по готовой сборке. Отказ — SkipError (вызывающий откатывает к точке сохранения). */
async function sendBuilt(
  client: PoolClient,
  monthStart: string,
  employeeId: number,
  unitId: number | null,
  built: IBuiltDismissalTimesheet | undefined,
  accessible: readonly string[] | 'all',
  userId: string,
): Promise<DismissalSendOutcome> {
  if (!built) throw new SkipError('Табель не собрался — обновите страницу или сообщите администратору');
  if (built.blockReason) throw new SkipError(built.blockReason);
  if (built.configErrors.length > 0) throw new SkipError('Повреждён режим табелирования — сообщите администратору');
  if (accessible !== 'all') {
    const allowed = new Set(accessible);
    if (built.payload.department_periods.some(period => !period.department_id || !allowed.has(period.department_id))) {
      throw new SkipError('Часть месяца — в отделе вне вашего доступа');
    }
  }

  const latest = unitId != null
    ? (await client.query<{ revision: number; content_hash: string; objects_hash: string }>(
      `SELECT revision, content_hash, objects_hash FROM timesheet_dismissal_1c_versions
        WHERE unit_id = $1 ORDER BY revision DESC LIMIT 1`,
      [unitId],
    )).rows[0]
    : undefined;

  const dependsOn = await detachFromDepartmentVersions(client, employeeId, built);
  if (unitId != null && latest && dependsOn.length === 0
    && latest.content_hash === built.contentHash && latest.objects_hash === built.objectsHash) {
    return { employee_id: employeeId, result: 'unchanged', dismissal_id: unitId, revision: Number(latest.revision) };
  }

  const savedUnitId = Number((await client.query<{ id: number | string }>(
    `INSERT INTO timesheet_dismissal_1c_units (employee_id, month, organization) VALUES ($1, $2::date, $3)
     ON CONFLICT (employee_id, month) DO UPDATE SET organization = EXCLUDED.organization
     RETURNING id`,
    [employeeId, monthStart, built.organization],
  )).rows[0]!.id);

  const revision = latest ? Number(latest.revision) + 1 : 1;
  const fileMark = (await loadFileExportMarks(client, monthStart, [employeeId])).get(employeeId) ?? null;
  await client.query(
    `INSERT INTO timesheet_dismissal_1c_versions (
       unit_id, revision, dismissal_date, dismissal_active, date_from, date_to, owned_dates,
       payload, content_hash, objects_payload, objects_hash, total_hours, depends_on, previous_file_export, created_by
     ) VALUES ($1, $2, $3::date, $4, $5::date, $6::date, $7::date[], $8::jsonb, $9, $10::jsonb, $11, $12, $13::jsonb, $14::jsonb, $15)`,
    [
      savedUnitId,
      revision,
      built.payload.dismissal.dismissal_date,
      built.payload.dismissal.active,
      built.payload.start_date,
      built.payload.end_date,
      built.ownedDates,
      JSON.stringify(built.payload),
      built.contentHash,
      JSON.stringify(built.objectsPayload),
      built.objectsHash,
      built.payload.total_hours,
      JSON.stringify(dependsOn),
      fileMark ? JSON.stringify(fileMark) : null,
      userId,
    ],
  );
  return { employee_id: employeeId, result: 'sent', dismissal_id: savedUnitId, revision, depends_on: dependsOn };
}

/**
 * Порция в одной транзакции под локами всех её сотрудников: одна сборка (прогон посещаемости — основная цена),
 * у каждого сотрудника своя точка сохранения — отказ одного не откатывает остальных.
 */
async function sendChunk(
  client: PoolClient,
  monthStart: string,
  chunk: readonly IDismissalCandidate[],
  context: IDismissalBuildContext,
  accessible: readonly string[] | 'all',
  userId: string,
): Promise<DismissalSendOutcome[]> {
  const ids = chunk.map(candidate => candidate.employee_id);
  const unitRows = (await client.query<{ id: number | string; employee_id: number | string }>(
    `SELECT id, employee_id FROM timesheet_dismissal_1c_units
      WHERE employee_id = ANY($1::int[]) AND month = $2::date ORDER BY id FOR UPDATE`,
    [ids, monthStart],
  )).rows;
  const unitIdByEmployee = new Map(unitRows.map(row => [Number(row.employee_id), Number(row.id)]));
  const current = new Map((await client.query<{ id: number | string; employment_status: string | null; dismissal_date: string | null }>(
    'SELECT id, employment_status, dismissal_date::text AS dismissal_date FROM employees WHERE id = ANY($1::int[])',
    [ids],
  )).rows.map(row => [Number(row.id), row]));

  // Увольнение могли поменять между списком и отправкой: отправляем только то, что видели кадры.
  const outcomes = new Map<number, DismissalSendOutcome>();
  const buildable = chunk.filter(candidate => {
    if (candidate.status !== 'fired') return true;
    const row = current.get(candidate.employee_id);
    if (row?.employment_status === 'fired' && row.dismissal_date === candidate.dismissal_date) return true;
    outcomes.set(candidate.employee_id, {
      employee_id: candidate.employee_id, result: 'skipped', reason: 'Увольнение изменилось — обновите страницу',
    });
    return false;
  });
  const built = await buildDismissalTimesheets(client, monthStart, buildable, context);

  for (const candidate of buildable) {
    const employeeId = candidate.employee_id;
    await client.query('SAVEPOINT dismissal_1c_employee');
    try {
      outcomes.set(employeeId, await sendBuilt(
        client, monthStart, employeeId, unitIdByEmployee.get(employeeId) ?? null, built.get(employeeId), accessible, userId,
      ));
      await client.query('RELEASE SAVEPOINT dismissal_1c_employee');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT dismissal_1c_employee');
      await client.query('RELEASE SAVEPOINT dismissal_1c_employee');
      if (!(err instanceof SkipError)) throw err;
      outcomes.set(employeeId, { employee_id: employeeId, result: 'skipped', reason: err.message });
    }
  }
  return chunk.map(candidate => outcomes.get(candidate.employee_id)!);
}

/** Отправка выбранных за месяц monthStart ('YYYY-MM-01'). Порядок — как в списке; остаток бюджета — remaining_ids. */
export async function sendDismissalTimesheets(input: {
  monthStart: string;
  employeeIds: readonly number[];
  accessible: readonly string[] | 'all';
  userId: string;
  budgetMs?: number;
}): Promise<IDismissalSendResult> {
  const { monthStart, accessible, userId } = input;
  if (!isMonthSendable(monthStart)) {
    throw new DismissalSendError(400, 'Этот месяц не отправляется: с сентября 2026, не старше трёх месяцев и не будущий', 'MONTH_NOT_SENDABLE');
  }
  if (!(await isDismissalApiReady())) {
    throw new DismissalSendError(409, '1С ещё не подключена к приёму табелей уволенных', 'API_NOT_READY');
  }

  const requested = new Set(input.employeeIds);
  const candidates = (await listDismissalCandidates(monthStart, accessible))
    .filter(candidate => requested.has(candidate.employee_id));
  const found = new Set(candidates.map(candidate => candidate.employee_id));
  const results: DismissalSendOutcome[] = [...requested]
    .filter(id => !found.has(id))
    .map(id => ({ employee_id: id, result: 'skipped' as const, reason: 'Нет в списке уволенных этого месяца' }));

  const sendable: IDismissalCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.status === 'planned') {
      results.push({
        employee_id: candidate.employee_id,
        result: 'skipped',
        reason: `Увольнение ${formatRu(candidate.dismissal_date)} — отправка после даты увольнения`,
      });
    } else if (candidate.excluded_from_1c) {
      results.push({ employee_id: candidate.employee_id, result: 'skipped', reason: 'Сотрудник не выгружается в 1С' });
    } else {
      sendable.push(candidate);
    }
  }

  const context = await loadDismissalBuildContext();
  const started = Date.now();
  const budget = input.budgetMs ?? SEND_BUDGET_MS;
  const remaining: number[] = [];
  for (let offset = 0; offset < sendable.length; offset += SEND_CHUNK_SIZE) {
    const chunk = sendable.slice(offset, offset + SEND_CHUNK_SIZE);
    if (Date.now() - started > budget) {
      remaining.push(...chunk.map(candidate => candidate.employee_id));
      continue;
    }
    results.push(...await withTimesheetSnapshotTransaction(
      chunk.map(candidate => ({ employeeId: candidate.employee_id, workDate: monthStart })),
      client => sendChunk(client, monthStart, chunk, context, accessible, userId),
    ));
  }
  // Порядок ответа — как в запросе.
  const order = new Map([...requested].map((id, index) => [id, index]));
  results.sort((a, b) => (order.get(a.employee_id) ?? 0) - (order.get(b.employee_id) ?? 0));
  return { results, remaining_ids: remaining };
}
