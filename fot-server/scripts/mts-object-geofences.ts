/**
 * Геозоны объектов по точкам МТС после входа по СКУД (план 30.11.2026).
 *
 * Отчёт — где есть чтение прод-БД и ENCRYPTION_KEY из .env (30.11 локально на роли только для чтения:
 * 145 782 точки расшифровались); запись — на сервере, из /opt/fot-build:
 *   cd fot-server && npx tsx scripts/mts-object-geofences.ts [--out mts-object-geofences.plan.json]
 *     — отчёт в консоль и план действий в файл; в БД НИЧЕГО не пишется.
 *   cd fot-server && npx tsx scripts/mts-object-geofences.ts --apply mts-object-geofences.plan.json
 *     — ровно действия из файла (лишние строки из него можно удалить до запуска), одной транзакцией;
 *       перед каждой записью — перепроверка; рядом пишется SQL отката (без COMMIT). Повтор того же
 *       файла — 0 записей.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { closeDb, withTransaction } from '../src/config/postgres.js';
import { applyObjectZoneActions } from '../src/services/mts-object-zones.apply.js';
import { buildObjectZonesReport, type IObjectZoneReport } from '../src/services/mts-object-zones.loader.js';
import { redRate, type ISliceStats, type ObjectAction } from '../src/services/mts-object-zones.js';

const PLAN_VERSION = 1;
const DEFAULT_PLAN = 'mts-object-geofences.plan.json';

const argValue = (flag: string): string | null => {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
};

const pct = (stats: ISliceStats): string =>
  stats.points > 0 ? `${stats.red}/${stats.points} = ${(redRate(stats) * 100).toFixed(1)} %` : 'нет точек';

const sliceLine = (title: string, s: ISliceStats): string => {
  const confirm = s.visitsWithFar > 0
    ? `; 2 точки: ${s.redConfirmed} (убрано ${s.red - s.redConfirmed}), задержка ${s.confirmDelayMedianMin ?? '—'} мин,`
      + ` вторая точка в ${Math.round((s.visitsWithSecondPoint / s.visitsWithFar) * 100)} % визитов с дальней`
    : '';
  return `    ${title}: ${pct(s)} (${s.people} чел., ${s.visits} виз., ${s.days} дн.)${confirm}`;
};

const actionTitle = (a: ObjectAction): string => {
  switch (a.type) {
    case 'keep': return 'ОСТАВИТЬ привязанную зону';
    case 'unlink': return `СНЯТЬ привязку «${a.geofenceName}»`;
    case 'link': return `ПРИВЯЗАТЬ к нарисованной «${a.geofenceName}»`;
    case 'create': return `СОЗДАТЬ «${a.name}», круг ${a.radiusM} м`;
    case 'none': return `БЕЗ ЗОНЫ: ${a.reason}${a.address ? ` · адрес: ${a.address}` : ''}`;
    default: return 'неизвестное действие';
  }
};

const printObject = (o: IObjectZoneReport): void => {
  console.log(`\n■ ${o.objectName}`);
  for (const a of o.actions) console.log(`  → ${actionTitle(a)}`);
  console.log(`  построение: ${o.buildPeople} чел., ${o.buildPoints} точек первых 30 мин, ${o.buildVisits} визитов;`
    + ` выбросов ${o.outlierPeople} чел.; контроль: ${o.controlVisits} визитов`);
  if (o.center) console.log(`  центр ${o.center.lat.toFixed(5)}, ${o.center.lng.toFixed(5)}`);
  if (o.radius) {
    console.log(`  радиус: P90 до ограничения ${o.radius.rawP90M} м; пробовали `
      + o.radius.tried.map(t => `${t.radiusM} м — ${(t.redRate * 100).toFixed(1)} % (${t.points} т.)`).join(', '));
  }
  if (o.nearbyZones.length > 0) {
    console.log(`  зоны в пределах 1 км: ${o.nearbyZones.map(z => `«${z.name}» ${z.distanceM} м`).join(', ')}`);
  }
  for (const v of o.variants) {
    console.log(`  вариант ${v.kind === 'linked' ? 'привязанная' : v.kind === 'drawn' ? 'нарисованная' : 'свой круг'} «${v.name}»:`
      + ` ${v.eligible ? 'ГОДНА' : `не годна — ${v.reason}`}`);
    console.log(sliceLine('в смену, закрытые (решающий)', v.slices.inShiftClosed));
    console.log(sliceLine('в смену, без выхода', v.slices.inShiftOpen));
    console.log(sliceLine('первые 30 мин, закрытые', v.slices.first30Closed));
    console.log(sliceLine('первые 30 мин, без выхода', v.slices.first30Open));
  }
};

const report = async (outFile: string): Promise<void> => {
  const result = await buildObjectZonesReport();
  console.log(`Отчёт геозон объектов: окно ${result.windowFrom} — ${result.today}, контроль с ${result.controlFrom}.`
    + ` Расшифровано точек: ${result.decrypt.ok}, не расшифровано: ${result.decrypt.failed}.`);
  const withData = result.objects.filter(o => o.buildVisits + o.controlVisits > 0 || o.variants.length > 0);
  for (const o of withData) printObject(o);
  const quiet = result.objects.filter(o => !withData.includes(o));
  if (quiet.length > 0) console.log(`\nБез визитов с точками МТС: ${quiet.map(o => o.objectName).join(', ')}`);

  const count = (type: ObjectAction['type']) => result.actions.filter(a => a.type === type).length;
  console.log(`\nИтого действий: создать ${count('create')}, привязать ${count('link')}, снять привязку ${count('unlink')},`
    + ` оставить ${count('keep')}, без зоны ${count('none')}.`);
  writeFileSync(outFile, JSON.stringify({ version: PLAN_VERSION, ...result }, null, 2));
  console.log(`План записан: ${outFile}. В БД ничего не записано.`);
};

interface IPlanFile {
  version: number;
  actions: ObjectAction[];
}

const sqlString = (value: string): string => `'${value.replace(/'/g, "''")}'`;

const apply = async (planFile: string): Promise<void> => {
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as IPlanFile;
  if (plan.version !== PLAN_VERSION || !Array.isArray(plan.actions)) throw new Error('Файл плана не той версии или без actions');

  const done = await withTransaction(client => applyObjectZoneActions(client, plan.actions));

  for (const c of done.created) console.log(`создана «${c.name}» (${c.geofenceId}) → объект ${c.objectId}`);
  for (const l of done.linked) console.log(`привязана зона ${l.geofenceId} → объект ${l.objectId}`);
  for (const u of done.unlinked) console.log(`снята привязка зоны ${u.geofenceId} ← объект ${u.objectId}`);
  for (const s of done.skipped) console.log(`пропуск: ${s}`);
  console.log(`Итого: создано ${done.created.length}, привязано ${done.linked.length}, снято ${done.unlinked.length},`
    + ` пропущено ${done.skipped.length}.`);

  if (done.created.length + done.linked.length + done.unlinked.length > 0) {
    const pair = (p: { geofenceId: string; objectId: string }) => `(${sqlString(p.geofenceId)}::uuid, ${sqlString(p.objectId)}::uuid)`;
    const lines = [
      `-- Откат ${planFile}, ${new Date().toISOString()}. Проверить вывод, затем COMMIT отдельно.`,
      'BEGIN;',
      ...(done.linked.length > 0
        ? [`DELETE FROM mts_geofence_objects WHERE (geofence_id, skud_object_id) IN (${done.linked.map(pair).join(', ')});`]
        : []),
      ...(done.created.length > 0
        ? [`DELETE FROM mts_geofences WHERE id IN (${done.created.map(c => `${sqlString(c.geofenceId)}::uuid`).join(', ')});`]
        : []),
      ...done.unlinked.map(u =>
        `INSERT INTO mts_geofence_objects (geofence_id, skud_object_id, assigned_at) VALUES ${pair(u)} ON CONFLICT DO NOTHING;`),
    ];
    const rollbackFile = `${planFile}.rollback.${Date.now()}.sql`;
    writeFileSync(rollbackFile, `${lines.join('\n')}\n`);
    console.log(`SQL отката: ${rollbackFile}`);
  }
};

const main = async (): Promise<void> => {
  const applyFile = argValue('--apply');
  if (applyFile) await apply(applyFile);
  else await report(argValue('--out') ?? DEFAULT_PLAN);
};

main()
  .catch((error) => {
    console.error('Не выполнено:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => { void closeDb(); });
