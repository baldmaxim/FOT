/**
 * «Питание на участок» (миграция 404): запись документа участка.
 *
 * Сохранение — withTimesheetSnapshotTransaction: замки табеля (сотрудник, месяц) до снимка, внутри всё считается
 * заново тем же кодом, что превью (дни, отказы, доли); хеш превью не совпал или состав вышел за взятые замки — 409 с
 * новым превью, ничего не записано. ✎ — новая версия журнала: тот же человек — UPDATE строки, новый — INSERT,
 * выбывший — пометка удаления (402). 🗑 — пометка документа и всех его строк. Перед COMMIT каждой записи проверяется
 * инвариант документа.
 */
import * as Sentry from '@sentry/node';
import type { PoolClient } from 'pg';

import { withTransaction } from '../config/postgres.js';
import { monthBounds } from './payroll/brigade-salary-source.service.js';
import { lockPayrollEmployee } from './payroll/payroll-terms.service.js';
import { computeSiteDays } from './staff-deduction-distribution-days.service.js';
import {
  buildDistributionPreview,
  loadDistributionActiveRows,
  type IDistributionPreview,
} from './staff-deduction-distribution-preview.js';
import {
  DELETED,
  DistributionError,
  getDistribution,
  loadHead,
  NOT_FOUND,
  poolExec,
  PREVIEW_STALE_MESSAGE,
  previewParams,
  requireKind,
  requireRights,
  resolveInput,
  STALE,
  touchedEmployeeIds,
  type IDistributionDocument,
  type IDistributionInput,
  type IDistributionWriteContext,
  type IDocumentHead,
} from './staff-deduction-distribution.service.js';
import { amountToKopecks, kopecksToAmount, requestHash } from './staff-deduction-distribution.split.js';
import type { IDocumentDeleter } from './staff-deductions.service.js';
import { listScopedMembersByDepartment } from './timesheet-department-assignments.service.js';
import { withTimesheetSnapshotTransaction } from './timesheet-snapshot-tx.js';

/** Замки табеля: состав участка за месяц (как в computeSiteDays) и строки документа сейчас. */
const lockSet = async (month: string, brigadeIds: string[], extraIds: number[]): Promise<Set<number>> => {
  const { start, end } = monthBounds(month);
  const members = await listScopedMembersByDepartment(brigadeIds, start, end, { firedInDismissalMonth: true });
  return new Set([...members.keys(), ...extraIds]);
};

const lockPairs = (ids: Set<number>, month: string) => [...ids].map(employeeId => ({ employeeId, workDate: `${month}-01` }));

/** Сохранить можно: сумма поделена, хеш есть, отказов у участников нет. */
const assertWritable = (preview: IDistributionPreview): void => {
  if (preview.split_error) throw new DistributionError(400, 'SPLIT_FAILED', preview.split_error);
  if (preview.refused_count > 0) {
    throw new DistributionError(400, 'REFUSED', `Удержание не добавить ${preview.refused_count} сотрудникам — уберите их из расчёта`);
  }
  if (!preview.object_id) throw new DistributionError(400, 'OBJECT_REQUIRED', 'Выберите объект');
  if (!preview.preview_hash) throw new DistributionError(400, 'AMOUNT_REQUIRED', 'Укажите сумму на участок');
};

/** Расчёт вышел за взятые замки или хеш не совпал: окно видело не то, что запишется. */
const isPreviewStale = (preview: IDistributionPreview, locked: Set<number>, expectedHash: string): boolean => (
  preview.rows.some(row => !locked.has(row.employee_id)) || preview.preview_hash !== expectedHash
);

/** Сериализация с другими записями зарплаты этих сотрудников — по возрастанию id (без взаимных блокировок). */
const lockPayrollEmployees = async (client: PoolClient, ids: number[]): Promise<void> => {
  for (const id of [...new Set(ids)].sort((a, b) => a - b)) await lockPayrollEmployee(client, id);
};

/** Участники нового расчёта: строки с долей. */
const shares = (preview: IDistributionPreview) => preview.rows.filter(row => row.amount !== null && !row.excluded);

const insertVersion = async (
  client: PoolClient,
  distributionId: number,
  revision: number,
  preview: IDistributionPreview,
  actor: IDocumentDeleter,
): Promise<void> => {
  await client.query(
    `INSERT INTO staff_deduction_distribution_versions
       (distribution_id, revision, total_amount, total_days, supervisor_employee_id, supervisor_name,
        brigade_ids, brigade_names, excluded_employee_ids, calculated_at, created_by, created_by_name,
        object_id, object_name)
     VALUES ($1, $2, $3::numeric, $4, $5, $6, $7::uuid[], $8::text[], $9::int[], $10::timestamptz, $11::uuid, $12,
             $13::uuid, $14)`,
    [
      distributionId, revision, preview.total_amount, preview.total_days, preview.supervisor.employee_id,
      preview.supervisor.full_name, preview.brigades.map(b => b.id), preview.brigades.map(b => b.name),
      preview.rows.filter(row => row.excluded).map(row => row.employee_id), preview.calculated_at,
      actor.userId, actor.name, preview.object_id, preview.object_name,
    ],
  );
};

const insertRows = async (
  client: PoolClient,
  distribution: { id: number; revision: number; kind_id: number; month: string },
  rows: ReturnType<typeof shares>,
): Promise<Array<{ id: number; employee_id: number }>> => {
  if (rows.length === 0) return [];
  return (await client.query<{ id: number; employee_id: number }>(
    `INSERT INTO staff_deductions
       (employee_id, kind_id, month, amount, distribution_id, distribution_revision, worked_days, brigade_days)
     SELECT u.employee_id, $1, ($2 || '-01')::date, u.amount, $3, $4, u.days, u.brigade_days
       FROM unnest($5::int[], $6::numeric[], $7::int[], $8::jsonb[]) AS u(employee_id, amount, days, brigade_days)
     RETURNING id, employee_id`,
    [
      distribution.kind_id, distribution.month, distribution.id, distribution.revision,
      rows.map(row => row.employee_id), rows.map(row => row.amount), rows.map(row => row.days),
      rows.map(row => JSON.stringify(row.brigade_days)),
    ],
  )).rows.map(row => ({ id: Number(row.id), employee_id: Number(row.employee_id) }));
};

/** Инвариант документа перед COMMIT: Σ строк = сумме версии, Σ дней = дням версии, месяц, вид и версия — документа. */
const assertInvariant = async (client: PoolClient, distributionId: number): Promise<void> => {
  const row = (await client.query<{ ok: boolean; detail: string }>(
    `SELECT (COALESCE(sum(s.amount), 0) = v.total_amount
             AND COALESCE(sum(s.worked_days), 0) = v.total_days
             AND COALESCE(bool_and(s.month = d.month AND s.kind_id = d.kind_id
                                   AND s.distribution_revision = d.revision), true)) AS ok,
            concat_ws(' ', 'rows', count(s.id), 'sum', COALESCE(sum(s.amount), 0), 'total', v.total_amount,
                      'days', COALESCE(sum(s.worked_days), 0), 'total_days', v.total_days) AS detail
       FROM staff_deduction_distributions d
       JOIN staff_deduction_distribution_versions v ON v.distribution_id = d.id AND v.revision = d.revision
       LEFT JOIN staff_deductions s ON s.distribution_id = d.id AND s.deleted_at IS NULL
      WHERE d.id = $1
      GROUP BY d.id, v.total_amount, v.total_days`,
    [distributionId],
  )).rows[0];
  if (!row?.ok) {
    const error = new Error(`Инвариант документа «Питание на участок» ${distributionId} нарушен: ${row?.detail ?? 'нет версии'}`);
    Sentry.captureException(error, { tags: { source: 'staff-deduction-distribution' }, extra: { distributionId } });
    throw error;
  }
};

const rowAudit = (
  preview: IDistributionPreview,
  distributionId: number,
  revision: number,
  employeeId: number,
  fullName: string,
  amount: string,
  days: number,
) => ({
  employee_id: employeeId,
  full_name: fullName,
  kind_id: preview.kind.id,
  kind_name: preview.kind.name,
  month: preview.month,
  amount,
  worked_days: days,
  distribution_id: distributionId,
  distribution_revision: revision,
});

const documentAudit = (preview: IDistributionPreview, distributionId: number, revision: number) => ({
  distribution_id: distributionId,
  revision,
  month: preview.month,
  kind_name: preview.kind.name,
  total_amount: preview.total_amount,
  total_days: preview.total_days,
  supervisor_name: preview.supervisor.full_name,
  brigade_names: preview.brigades.map(brigade => brigade.name),
  object_name: preview.object_name,
  excluded_employee_ids: preview.rows.filter(row => row.excluded).map(row => row.employee_id),
  workers: shares(preview).length,
});

export type DistributionWriteResult = { document: IDistributionDocument; replayed: boolean };

/** POST /distributions — создать документ. Повтор того же operation_id с тем же телом — «уже сохранено». */
export const createDistribution = async (
  input: IDistributionInput & { operation_id: string; preview_hash: string },
  ctx: IDistributionWriteContext,
): Promise<DistributionWriteResult> => {
  if (input.total_kopecks === null) throw new DistributionError(400, 'AMOUNT_REQUIRED', 'Укажите сумму на участок');
  const hash = requestHash({ ...input, total_kopecks: input.total_kopecks, brigade_ids: input.brigade_ids.map(id => id.toLowerCase()) });
  const replay = async (head: IDocumentHead): Promise<DistributionWriteResult> => {
    if (head.request_hash !== hash) {
      throw new DistributionError(409, 'OPERATION_CONFLICT', 'Этот расчёт уже сохранён с другими данными — откройте окно заново');
    }
    const document = await getDistribution(head.id);
    if (!document) throw NOT_FOUND();
    return { document, replayed: true };
  };
  const known = await loadHead(poolExec, 'operation_id = $1', input.operation_id);
  if (known) return replay(known);

  const resolved = await resolveInput(input);
  const locked = await lockSet(input.month, resolved.brigades.map(b => b.id), []);
  const outcome = await withTimesheetSnapshotTransaction(lockPairs(locked, input.month), async client => {
    // Первым чтением снимка: параллельный повтор того же operation_id, уже записанный, — «уже сохранено».
    const existing = await loadHead(client, 'operation_id = $1', input.operation_id);
    if (existing) return { state: 'replay' as const, head: existing };
    const site = await computeSiteDays(client, input.month, resolved.brigades, resolved.archiveDeptId);
    const preview = await buildDistributionPreview(client, site, previewParams(input, resolved, null));
    if (isPreviewStale(preview, locked, input.preview_hash)) return { state: 'stale' as const, preview };
    assertWritable(preview);
    await requireRights(ctx, touchedEmployeeIds(preview));
    const rows = shares(preview);
    await lockPayrollEmployees(client, rows.map(row => row.employee_id));

    const id = Number((await client.query<{ id: number }>(
      `INSERT INTO staff_deduction_distributions (operation_id, request_hash, month, kind_id, created_by, created_by_name)
       VALUES ($1::uuid, $2, ($3 || '-01')::date, $4, $5::uuid, $6)
       RETURNING id`,
      [input.operation_id, hash, input.month, resolved.kind.id, ctx.actor.userId, ctx.actor.name],
    )).rows[0].id);
    await insertVersion(client, id, 1, preview, ctx.actor);
    const inserted = await insertRows(client, { id, revision: 1, kind_id: resolved.kind.id, month: input.month }, rows);
    await assertInvariant(client, id);

    const rowById = new Map(rows.map(row => [row.employee_id, row]));
    for (const row of inserted) {
      const share = rowById.get(row.employee_id)!;
      await ctx.audit(client, 'STAFF_DEDUCTION_ADDED', { type: 'staff_deduction', id: row.id },
        rowAudit(preview, id, 1, share.employee_id, share.full_name, share.amount!, share.days));
    }
    await ctx.audit(client, 'STAFF_DEDUCTION_DISTRIBUTION_ADDED', { type: 'staff_deduction_distribution', id },
      documentAudit(preview, id, 1));
    return { state: 'saved' as const, id };
  });
  if (outcome.state === 'replay') return replay(outcome.head);
  if (outcome.state === 'stale') {
    throw new DistributionError(409, 'DISTRIBUTION_PREVIEW_STALE', PREVIEW_STALE_MESSAGE, outcome.preview);
  }
  const document = await getDistribution(outcome.id);
  if (!document) throw NOT_FOUND();
  return { document, replayed: false };
};

/** PUT /distributions/:id — пересчёт: новая версия журнала, строки — «было → станет». */
export const updateDistribution = async (
  distributionId: number,
  input: IDistributionInput & { revision: number; preview_hash: string },
  ctx: IDistributionWriteContext,
): Promise<DistributionWriteResult> => {
  if (input.total_kopecks === null) throw new DistributionError(400, 'AMOUNT_REQUIRED', 'Укажите сумму на участок');
  const head = await loadHead(poolExec, 'id = $1', distributionId);
  if (!head) throw NOT_FOUND();
  if (head.deleted_at) throw DELETED();
  if (head.revision !== input.revision) throw STALE();
  if (head.month !== input.month) throw new DistributionError(400, 'MONTH_FIXED', 'Месяц документа не меняется');

  const resolved = await resolveInput(input);
  const current = await loadDistributionActiveRows(poolExec, distributionId);
  const locked = await lockSet(input.month, resolved.brigades.map(b => b.id), current.map(row => row.employee_id));
  const outcome = await withTimesheetSnapshotTransaction(lockPairs(locked, input.month), async client => {
    const lockedHead = await loadHead(client, 'id = $1', distributionId, true);
    if (!lockedHead) throw NOT_FOUND();
    if (lockedHead.deleted_at) throw DELETED();
    if (lockedHead.revision !== input.revision) throw STALE();
    const previous = await loadDistributionActiveRows(client, distributionId);
    if (previous.some(row => !locked.has(row.employee_id))) {
      throw STALE();
    }
    const site = await computeSiteDays(client, input.month, resolved.brigades, resolved.archiveDeptId);
    const preview = await buildDistributionPreview(client, site, previewParams(input, resolved, distributionId));
    if (isPreviewStale(preview, locked, input.preview_hash)) return { state: 'stale' as const, preview };
    assertWritable(preview);
    await requireRights(ctx, touchedEmployeeIds(preview));
    const rows = shares(preview);
    await lockPayrollEmployees(client, [...rows.map(row => row.employee_id), ...previous.map(row => row.employee_id)]);

    const revision = lockedHead.revision + 1;
    await insertVersion(client, distributionId, revision, preview, ctx.actor);
    await client.query(
      'UPDATE staff_deduction_distributions SET revision = $2, updated_at = now() WHERE id = $1',
      [distributionId, revision],
    );
    const previousById = new Map(previous.map(row => [row.employee_id, row]));
    const kept = rows.filter(row => previousById.has(row.employee_id));
    const added = rows.filter(row => !previousById.has(row.employee_id));
    const newIds = new Set(rows.map(row => row.employee_id));
    const removed = previous.filter(row => !newIds.has(row.employee_id));

    const updated = kept.length === 0 ? [] : (await client.query<{ id: number; employee_id: number }>(
      `UPDATE staff_deductions s
          SET amount = u.amount, worked_days = u.days, brigade_days = u.brigade_days,
              distribution_revision = $2, updated_at = now()
         FROM unnest($3::int[], $4::numeric[], $5::int[], $6::jsonb[]) AS u(employee_id, amount, days, brigade_days)
        WHERE s.distribution_id = $1 AND s.deleted_at IS NULL AND s.employee_id = u.employee_id
        RETURNING s.id, s.employee_id`,
      [
        distributionId, revision, kept.map(row => row.employee_id), kept.map(row => row.amount),
        kept.map(row => row.days), kept.map(row => JSON.stringify(row.brigade_days)),
      ],
    )).rows;
    const inserted = await insertRows(client, { id: distributionId, revision, kind_id: head.kind_id, month: input.month }, added);
    const deleted = removed.length === 0 ? [] : (await client.query<{ id: number; employee_id: number }>(
      `UPDATE staff_deductions
          SET deleted_at = now(), deleted_by = $3::uuid, deleted_by_name = $4, updated_at = now()
        WHERE distribution_id = $1 AND deleted_at IS NULL AND employee_id = ANY($2::int[])
        RETURNING id, employee_id`,
      [distributionId, removed.map(row => row.employee_id), ctx.actor.userId, ctx.actor.name],
    )).rows;
    await assertInvariant(client, distributionId);

    const rowByEmployee = new Map(rows.map(row => [row.employee_id, row]));
    for (const row of updated) {
      const share = rowByEmployee.get(Number(row.employee_id))!;
      const before = previousById.get(share.employee_id)!;
      if (before.amount === share.amount && before.worked_days === share.days) continue;
      await ctx.audit(client, 'STAFF_DEDUCTION_UPDATED', { type: 'staff_deduction', id: Number(row.id) }, {
        before: rowAudit(preview, distributionId, lockedHead.revision, share.employee_id, before.full_name, before.amount, before.worked_days),
        after: rowAudit(preview, distributionId, revision, share.employee_id, share.full_name, share.amount!, share.days),
      });
    }
    for (const row of inserted) {
      const share = rowByEmployee.get(row.employee_id)!;
      await ctx.audit(client, 'STAFF_DEDUCTION_ADDED', { type: 'staff_deduction', id: row.id },
        rowAudit(preview, distributionId, revision, share.employee_id, share.full_name, share.amount!, share.days));
    }
    for (const row of deleted) {
      const before = previousById.get(Number(row.employee_id))!;
      await ctx.audit(client, 'STAFF_DEDUCTION_DELETED', { type: 'staff_deduction', id: Number(row.id) },
        rowAudit(preview, distributionId, lockedHead.revision, before.employee_id, before.full_name, before.amount, before.worked_days));
    }
    await ctx.audit(client, 'STAFF_DEDUCTION_DISTRIBUTION_UPDATED', { type: 'staff_deduction_distribution', id: distributionId }, {
      ...documentAudit(preview, distributionId, revision),
      previous_revision: lockedHead.revision,
    });
    return { state: 'saved' as const };
  });
  if (outcome.state === 'stale') {
    throw new DistributionError(409, 'DISTRIBUTION_PREVIEW_STALE', PREVIEW_STALE_MESSAGE, outcome.preview);
  }
  const document = await getDistribution(distributionId);
  if (!document) throw NOT_FOUND();
  return { document, replayed: false };
};

/** DELETE /distributions/:id — пометка документа и всех его строк (402). Повтор — 200 с прежними датой и автором. */
export const deleteDistribution = async (
  distributionId: number,
  ctx: IDistributionWriteContext,
): Promise<{ document: IDistributionDocument; already: boolean }> => {
  await requireKind();
  const already = await withTransaction(async client => {
    const head = await loadHead(client, 'id = $1', distributionId, true);
    if (!head) throw NOT_FOUND();
    if (head.deleted_at) return true;
    const rows = await loadDistributionActiveRows(client, distributionId);
    await requireRights(ctx, rows.map(row => row.employee_id));
    await lockPayrollEmployees(client, rows.map(row => row.employee_id));
    const deleted = (await client.query<{ id: number; employee_id: number }>(
      `UPDATE staff_deductions
          SET deleted_at = now(), deleted_by = $2::uuid, deleted_by_name = $3, updated_at = now()
        WHERE distribution_id = $1 AND deleted_at IS NULL
        RETURNING id, employee_id`,
      [distributionId, ctx.actor.userId, ctx.actor.name],
    )).rows;
    await client.query(
      `UPDATE staff_deduction_distributions
          SET deleted_at = now(), deleted_by = $2::uuid, deleted_by_name = $3, updated_at = now()
        WHERE id = $1`,
      [distributionId, ctx.actor.userId, ctx.actor.name],
    );
    const byEmployee = new Map(rows.map(row => [row.employee_id, row]));
    for (const row of deleted) {
      const before = byEmployee.get(Number(row.employee_id))!;
      await ctx.audit(client, 'STAFF_DEDUCTION_DELETED', { type: 'staff_deduction', id: Number(row.id) }, {
        employee_id: before.employee_id,
        full_name: before.full_name,
        month: head.month,
        amount: before.amount,
        worked_days: before.worked_days,
        distribution_id: distributionId,
        distribution_revision: head.revision,
      });
    }
    await ctx.audit(client, 'STAFF_DEDUCTION_DISTRIBUTION_DELETED', { type: 'staff_deduction_distribution', id: distributionId }, {
      distribution_id: distributionId,
      revision: head.revision,
      month: head.month,
      workers: deleted.length,
      total_amount: kopecksToAmount(rows.reduce((sum, row) => sum + amountToKopecks(row.amount), 0n)),
    });
    return false;
  });
  const document = await getDistribution(distributionId);
  if (!document) throw NOT_FOUND();
  return { document, already };
};
