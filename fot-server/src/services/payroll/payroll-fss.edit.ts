/**
 * Правка реестра ФСС в «Справочнике» (миграция 411): строка (сотрудник у строки 1С, даты, дни, суммы, месяц отражения,
 * галочка «Отражать в ЗП»), «Копировать» строку (часть больничного — свои дни и сумма), «Удалить» копию. Право —
 * canEditPayouts1c (контроллер).
 *
 * Одна правка — одна транзакция: блокировка реестра по ГУИДу (та же, что берёт приём из 1С: он ждать не будет, получит
 * «занято» и повторит), шапка и строки FOR UPDATE, для галочки — ещё блокировка сотрудника (тот же больничный в другом
 * реестре). Снятый в 1С реестр не правится. Те же значения — «без изменений», без записи (двойной клик, повтор). Иначе
 * ревизия должна совпасть с той, что видел пользователь, — 409, если реестр за это время изменили. Повтор «Копировать»
 * узнаётся по operation_id до проверки ревизии, повтор «Удалить» — по журналу. Запись: ревизия + 1, журнал со снимком
 * строк «до».
 *
 * Сотрудник меняется только у строки 1С: копии следуют за ней, галочки строки и копий снимаются (решение принималось
 * для другого получателя) — отметить заново. Значения 1С (source_*) правка не трогает: по ним новая версия из 1С
 * находит строку, по ним же лимит галочек группы.
 */
import type { PoolClient } from 'pg';

import { getPool } from '../../config/postgres.js';
import { rowsOf } from './payroll-1c-payouts.api.store.js';
import {
  fssLineChanges,
  fssRootOf,
  fssTickError,
  fssValuesError,
  type IFssLineFields,
  type IFssTickedElsewhere,
} from './payroll-fss.edit.rules.js';
import type { IFssStoredLine, IFssStoredRegistry } from './payroll-fss.rules.js';
import {
  bumpRevision,
  fssEmployeeLockKey,
  fssGuidLockKey,
  loadRegistryById,
  loadStoredLines,
  snapshotLines,
  syncLinesWithHeader,
  waitLocks,
  writeJournal,
} from './payroll-fss.store.js';
import { centsToAmount } from './payroll-summary.attribution.js';

export class FssEditError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
  }
}

export interface IFssEditResult {
  action: 'edited' | 'unchanged';
  revision: number;
  changes: string[];
  /** Строка: правленая, новая копия, удалённая копия. */
  line_id: number;
}

const LOCK_TIMEOUT = '10s';
const PG_LOCK_NOT_AVAILABLE = '55P03';
const PG_NUMERIC_OUT_OF_RANGE = '22003';
const PG_FOREIGN_KEY_VIOLATION = '23503';
const REVISION_CONFLICT = 'Реестр изменился: пришла новая версия из 1С или его исправил другой пользователь. Откройте его заново';

const pgCode = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

interface IEditScope {
  client: PoolClient;
  registry: IFssStoredRegistry;
  lines: IFssStoredLine[];
  userId: string | null;
  userName: string | null;
}

const inEditTransaction = async <T>(registryId: number, userId: string | null, fn: (scope: IEditScope) => Promise<T>): Promise<T> => {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    const [pre] = await rowsOf<{ guid: string }>(client, 'SELECT registry_guid::text AS guid FROM payroll_fss_registries WHERE id = $1', [registryId]);
    if (!pre) throw new FssEditError(404, 'Реестр не найден');
    await waitLocks(client, [fssGuidLockKey(pre.guid)]);
    const registry = await loadRegistryById(client, registryId);
    if (!registry) throw new FssEditError(404, 'Реестр не найден');
    if (registry.state === 'cancelled') {
      throw new FssEditError(409, 'Реестр снят в 1С (пометка удаления или не проведён) — его суммы не учитываются, правка недоступна');
    }
    const lines = await loadStoredLines(client, registryId);
    const [user] = userId
      ? await rowsOf<{ full_name: string | null }>(client, 'SELECT full_name FROM user_profiles WHERE id = $1::uuid', [userId])
      : [];
    const result = await fn({ client, registry, lines, userId, userName: user?.full_name ?? null });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (pgCode(error) === PG_LOCK_NOT_AVAILABLE) {
      throw new FssEditError(409, 'Реестр сейчас принимается из 1С — повторите через минуту');
    }
    if (pgCode(error) === PG_NUMERIC_OUT_OF_RANGE) throw new FssEditError(400, 'Слишком большая сумма');
    if (pgCode(error) === PG_FOREIGN_KEY_VIOLATION) throw new FssEditError(400, 'Сотрудник не найден');
    throw error;
  } finally {
    client.release();
  }
};

const assertRevision = (registry: IFssStoredRegistry, expected: number): void => {
  if (registry.revision !== expected) throw new FssEditError(409, REVISION_CONFLICT);
};

/** Отмеченные строки сотрудника в других действующих реестрах (больничный их группы) — под блокировкой сотрудника. */
const tickedElsewhere = async (client: PoolClient, employeeId: number, registryId: number): Promise<IFssTickedElsewhere[]> => {
  await waitLocks(client, [fssEmployeeLockKey(employeeId)]);
  const rows = await rowsOf<{
    registry_number: string; registry_date: string; sick_leave_doc: string | null; sick_leave_number: string | null;
    date_from: string | null; date_to: string | null;
  }>(
    client,
    `SELECT r.registry_number, to_char(r.registry_date, 'YYYY-MM-DD') AS registry_date, root.sick_leave_doc,
            root.sick_leave_number, to_char(root.source_date_from, 'YYYY-MM-DD') AS date_from,
            to_char(root.source_date_to, 'YYYY-MM-DD') AS date_to
       FROM payroll_fss_payments p
       JOIN payroll_fss_registries r ON r.id = p.registry_id AND r.state = 'active'
       JOIN payroll_fss_payments root ON root.id = CASE WHEN p.line_kind = '1c' THEN p.id ELSE p.root_line_id END
      WHERE p.employee_id = $1 AND p.reflect_in_salary AND p.registry_id <> $2`,
    [employeeId, registryId],
  );
  return rows.map(row => ({
    registryNumber: row.registry_number, registryDate: row.registry_date, sickLeaveDoc: row.sick_leave_doc,
    sickLeaveNumber: row.sick_leave_number, dateFrom: row.date_from, dateTo: row.date_to,
  }));
};

const assertTick = async (scope: IEditScope, input: {
  id: number | null; employeeId: number | null; amountCents: number; root: IFssStoredLine | null; wasTicked: boolean;
}): Promise<void> => {
  const elsewhere = !input.wasTicked && input.employeeId !== null
    ? await tickedElsewhere(scope.client, input.employeeId, scope.registry.id)
    : [];
  const error = fssTickError({
    candidate: { id: input.id, employeeId: input.employeeId, amountCents: input.amountCents, root: input.root },
    lines: scope.lines, wasTicked: input.wasTicked, elsewhere,
  });
  if (error) throw new FssEditError(400, error);
};

const valuesParams = (fields: IFssLineFields) => [
  fields.values.dateFrom, fields.values.dateTo, fields.values.days, centsToAmount(fields.values.grossCents),
  centsToAmount(fields.values.ndflCents), centsToAmount(fields.values.amountCents), fields.reflect, fields.reflectMonth,
];

/** Строка реестра: значения, месяц, галочка; у строки 1С — ещё сотрудник (employeeId undefined — не меняется). */
export const editFssLine = async (input: {
  registryId: number;
  lineId: number;
  expectedRevision: number;
  fields: IFssLineFields;
  employeeId?: number | null;
  userId: string | null;
}): Promise<IFssEditResult> => inEditTransaction(input.registryId, input.userId, async scope => {
  const { client, registry, lines } = scope;
  const line = lines.find(item => item.id === input.lineId);
  if (!line) throw new FssEditError(404, 'Строка реестра не найдена');
  const valuesError = fssValuesError(input.fields.values);
  if (valuesError) throw new FssEditError(400, valuesError);
  const employeeId = input.employeeId === undefined ? line.employeeId : input.employeeId;
  const employeeChanged = employeeId !== line.employeeId;
  if (employeeChanged && line.kind !== '1c') {
    throw new FssEditError(400, 'Сотрудника копии меняют в её строке 1С — копии следуют за ней');
  }
  if (employeeChanged && input.fields.reflect) {
    throw new FssEditError(400, 'Сотрудник изменён — сохраните строку, затем отметьте «Отражать в ЗП» заново');
  }
  const changes = fssLineChanges(line, input.fields, employeeId);
  if (changes.length === 0) return { action: 'unchanged', revision: registry.revision, changes: [], line_id: line.id };
  assertRevision(registry, input.expectedRevision);

  if (input.fields.reflect) {
    await assertTick(scope, {
      id: line.id, employeeId, amountCents: input.fields.values.amountCents, root: fssRootOf(line, lines), wasTicked: line.reflect,
    });
  }
  const copies = employeeChanged ? lines.filter(item => item.rootLineId === line.id) : [];
  const previousLines = await snapshotLines(client, registry.id, [line.id, ...copies.map(copy => copy.id)]);
  await client.query(
    `UPDATE payroll_fss_payments
        SET date_from = $2::date, date_to = $3::date, days = $4, amount_gross = $5::numeric, ndfl = $6::numeric,
            amount = $7::numeric, reflect_in_salary = $8, reflect_month = $9::date,
            employee_id = $10, employee_manual = employee_manual OR $11,
            resolution_reason = CASE WHEN $11 THEN 'Сотрудник выбран в ФОТ вручную' ELSE resolution_reason END,
            updated_at = now(), updated_by = $12::uuid, updated_by_name = $13
      WHERE id = $1`,
    [line.id, ...valuesParams(input.fields), employeeId, employeeChanged, scope.userId, scope.userName],
  );
  if (copies.length > 0) {
    await client.query(
      `UPDATE payroll_fss_payments
          SET employee_id = $2, reflect_in_salary = false, updated_at = now(), updated_by = $3::uuid, updated_by_name = $4
        WHERE id = ANY($1::bigint[])`,
      [copies.map(copy => copy.id), employeeId, scope.userId, scope.userName],
    );
  }
  const revision = await bumpRevision(client, registry.id);
  await writeJournal(client, {
    registryId: registry.id, action: 'edit', revisionBefore: registry.revision, revisionAfter: revision, lineId: line.id,
    changes, previousLines, userId: scope.userId, userName: scope.userName,
  });
  return { action: 'edited', revision, changes, line_id: line.id };
});

/** «Копировать»: новая строка группы строки 1С (копия копии — та же группа) со своими днями и суммой. */
export const copyFssLine = async (input: {
  registryId: number;
  fromLineId: number;
  operationId: string;
  expectedRevision: number;
  fields: IFssLineFields;
  userId: string | null;
}): Promise<IFssEditResult> => inEditTransaction(input.registryId, input.userId, async scope => {
  const { client, registry, lines } = scope;
  // Повтор после обрыва связи: та же операция уже записана — её результат, до проверки ревизии.
  const [done] = await rowsOf<{ registry_id: string; line_id: string | null }>(
    client, 'SELECT registry_id, line_id FROM payroll_fss_journal WHERE operation_id = $1::uuid', [input.operationId],
  );
  if (done) {
    if (Number(done.registry_id) !== registry.id) throw new FssEditError(409, 'Операция уже выполнена в другом реестре');
    return { action: 'unchanged', revision: registry.revision, changes: [], line_id: Number(done.line_id) };
  }
  assertRevision(registry, input.expectedRevision);
  const from = lines.find(item => item.id === input.fromLineId);
  if (!from) throw new FssEditError(404, 'Строка реестра не найдена');
  const root = fssRootOf(from, lines);
  if (!root) throw new FssEditError(409, 'Строки 1С этой копии больше нет в реестре — копировать её нельзя');
  const valuesError = fssValuesError(input.fields.values);
  if (valuesError) throw new FssEditError(400, valuesError);
  if (input.fields.reflect) {
    await assertTick(scope, {
      id: null, employeeId: root.employeeId, amountCents: input.fields.values.amountCents, root, wasTicked: false,
    });
  }
  await client.query('SET CONSTRAINTS payroll_fss_payments_registry_line_unique DEFERRED');
  const [inserted] = await rowsOf<{ id: string }>(
    client,
    `INSERT INTO payroll_fss_payments (registry_id, registry_guid, registry_number, registry_date, period_month, registry_hash,
       line_no, line_kind, root_line_id, full_name_1c, person_id_all, id_fot_1c, sick_leave_doc, sick_leave_number, reason,
       date_from, date_to, days, amount_gross, ndfl, amount, reflect_in_salary, reflect_month, employee_id, employee_manual,
       resolution_reason, updated_at, updated_by, updated_by_name)
     SELECT root.registry_id, root.registry_guid, root.registry_number, root.registry_date, root.period_month,
            root.registry_hash, (SELECT max(x.line_no) + 1 FROM payroll_fss_payments x WHERE x.registry_id = root.registry_id),
            'copy', root.id, root.full_name_1c, root.person_id_all, root.id_fot_1c, root.sick_leave_doc,
            root.sick_leave_number, root.reason, $2::date, $3::date, $4, $5::numeric, $6::numeric, $7::numeric, $8, $9::date,
            root.employee_id, false, 'Копия строки ' || root.line_no, now(), $10::uuid, $11
       FROM payroll_fss_payments root
      WHERE root.id = $1
     RETURNING id`,
    [root.id, ...valuesParams(input.fields), scope.userId, scope.userName],
  );
  const lineId = Number(inserted.id);
  await syncLinesWithHeader(client, registry.id);
  const revision = await bumpRevision(client, registry.id);
  const changes = [`копия строки ${root.lineNo}`, ...(input.fields.reflect ? ['отражать в ЗП'] : [])];
  await writeJournal(client, {
    registryId: registry.id, action: 'copy', revisionBefore: registry.revision, revisionAfter: revision, lineId,
    changes, operationId: input.operationId, userId: scope.userId, userName: scope.userName,
  });
  return { action: 'edited', revision, changes, line_id: lineId };
});

/** «Удалить» копию (строки 1С удаляет только новая версия из 1С). */
export const deleteFssCopy = async (input: {
  registryId: number;
  lineId: number;
  expectedRevision: number;
  userId: string | null;
}): Promise<IFssEditResult> => inEditTransaction(input.registryId, input.userId, async scope => {
  const { client, registry, lines } = scope;
  const line = lines.find(item => item.id === input.lineId);
  if (!line) {
    const [done] = await rowsOf<{ id: string }>(
      client, `SELECT id FROM payroll_fss_journal WHERE registry_id = $1 AND action = 'delete' AND line_id = $2 LIMIT 1`,
      [registry.id, input.lineId],
    );
    if (done) return { action: 'unchanged', revision: registry.revision, changes: [], line_id: input.lineId };
    throw new FssEditError(404, 'Строка реестра не найдена');
  }
  if (line.kind !== 'copy') throw new FssEditError(400, 'Строку из 1С удалить нельзя — удалить можно только копию');
  assertRevision(registry, input.expectedRevision);
  const previousLines = await snapshotLines(client, registry.id, [line.id]);
  await client.query('SET CONSTRAINTS payroll_fss_payments_registry_line_unique DEFERRED');
  await client.query('DELETE FROM payroll_fss_payments WHERE id = $1', [line.id]);
  await syncLinesWithHeader(client, registry.id);
  const revision = await bumpRevision(client, registry.id);
  const changes = [`удалена копия строки ${line.lineNo}`];
  await writeJournal(client, {
    registryId: registry.id, action: 'delete', revisionBefore: registry.revision, revisionAfter: revision, lineId: line.id,
    changes, previousLines, userId: scope.userId, userName: scope.userName,
  });
  return { action: 'edited', revision, changes, line_id: line.id };
});
