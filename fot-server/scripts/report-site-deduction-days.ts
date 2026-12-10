// «Питание на участок» (миграции 404, 406): дни рабочих участка за месяц на объекте — тем же кодом, что окно
// (computeSiteDays + siteOnObject), только чтение, в одном снимке БД. Сверка с файлом «Единого 1С» по объекту: число
// работающих и уволенных, Σ часов работающих, дни отдельных людей. Без --object — объект с наибольшим числом дней (как
// окно); objects — сводка по всем объектам бригад.
//
// Usage:
//   npx tsx scripts/report-site-deduction-days.ts --supervisor=52 --month=2026-11 [--object=uuid] [--brigades=uuid,uuid] [--names=Муродова,Нуралиев] [--all]

import { parseArgs } from 'node:util';

import { closeDb, query, runInReadOnlySnapshot } from '../src/config/postgres.js';
import { listSupervisedBrigadeIds } from '../src/services/brigade-supervisors.service.js';
import { computeSiteDays, siteOnObject } from '../src/services/staff-deduction-distribution-days.service.js';
import { resolveKnownArchiveDepartmentId } from '../src/services/timesheet-department-assignments.service.js';

const { values } = parseArgs({ args: process.argv.slice(2), strict: true, options: {
  supervisor: { type: 'string' }, month: { type: 'string' }, brigades: { type: 'string' }, names: { type: 'string' }, all: { type: 'boolean' },
  object: { type: 'string' },
} });

const MONTH = values.month ?? '';
if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(MONTH)) throw new Error('--month=YYYY-MM обязателен');
const SUPERVISOR = Number(values.supervisor);
if (!Number.isSafeInteger(SUPERVISOR) || SUPERVISOR <= 0) throw new Error('--supervisor=<id сотрудника> обязателен');
const NAMES = (values.names ?? '').split(',').map(name => name.trim()).filter(Boolean);

const main = async (): Promise<void> => {
  const brigadeIds = values.brigades ? values.brigades.split(',') : await listSupervisedBrigadeIds(SUPERVISOR);
  if (brigadeIds.length === 0) throw new Error('У начальника нет бригад');
  const brigades = (await query<{ id: string; name: string }>(
    `SELECT id::text AS id, name FROM org_departments WHERE id = ANY($1::uuid[]) AND kind = 'brigade' ORDER BY name`,
    [brigadeIds],
  ));
  const archiveId = await resolveKnownArchiveDepartmentId();
  const startedAt = Date.now();
  const byObject = await runInReadOnlySnapshot(client => computeSiteDays(client, MONTH, brigades, archiveId));
  const elapsed = Date.now() - startedAt;
  const objectId = values.object?.toLowerCase() ?? byObject.objects[0]?.object_id ?? null;
  const site = siteOnObject(byObject, objectId);

  const working = site.workers.filter(worker => worker.employment_status !== 'fired');
  const fired = site.workers.filter(worker => worker.employment_status === 'fired');
  console.log(JSON.stringify({
    month: MONTH,
    elapsed_ms: elapsed,
    object: byObject.objects.find(object => object.object_id === objectId)?.name ?? objectId,
    objects: byObject.objects,
    brigades: site.brigades.map(brigade => ({
      name: brigade.name,
      closed: brigade.closure.closed,
      open_ranges: brigade.closure.open_ranges,
      approvals: brigade.approvals.map(row => `${row.status}${row.unlocked ? ' (разблокирована)' : ''} ${row.start_date}–${row.end_date}`),
      workers: site.workers.filter(worker => (worker.brigade_days[brigade.id] ?? 0) > 0).length,
    })),
    supervisors: site.supervisor_ids.length,
    workers: site.workers.length,
    working: working.length,
    fired: fired.length,
    total_days: site.workers.reduce((sum, worker) => sum + worker.days, 0),
    working_hours: Math.round(working.reduce((sum, worker) => sum + worker.hours, 0) * 100) / 100,
    transfers_check: site.workers.filter(worker => worker.transfers_check).map(worker => worker.full_name),
    fired_list: fired.map(worker => ({ name: worker.full_name, dismissal: worker.dismissal_date, days: worker.days })),
    named: NAMES.map(prefix => site.workers
      .filter(worker => worker.full_name.startsWith(prefix))
      .map(worker => ({ name: worker.full_name, days: worker.days, hours: worker.hours, brigade_days: worker.brigade_days }))),
    all: values.all ? site.workers.map(worker => ({ id: worker.employee_id, days: worker.days, hours: worker.hours, brigade_days: worker.brigade_days, fired: worker.dismissal_date })) : undefined,
  }, null, 2));
};

main()
  .catch(err => { console.error(err); process.exitCode = 1; })
  .finally(() => closeDb());
