// Пересборка версий табеля после правки «обед в праздник» (решение 01.12.2026).
//
// Контекст. С 01.11.2026 (7fb4eb48) обед в праздник не вычитался на всех графиках. Теперь — только на графике
// с галочкой «Учитывать праздники РФ»; без галочки праздник — обычный день, обед вычитается. Редакции подач,
// собранные по прежнему правилу, хранят часы праздничных дней без вычета обеда — их читают API 1С, закрытая
// «Зарплата» и доли бригад. Скрипт сравнивает часы праздничных дней в последней редакции с живым расчётом
// и помечает подачи с расхождением операторской пометкой (markVersionDirtyForOperatorRebuild) — дальше их
// разбирает фоновый воркер timesheet-version-rebuild.service (батч 20, тик 60 сек).
//
// Пока подача помечена, публичный API отвечает 409 TIMESHEET_REBUILD_PENDING — штатное состояние протокола.
// Воркер пересобирает весь период подачи на текущих данных: в новую редакцию попадёт и другая накопившаяся
// разница, не только праздник. У пересобранных подач вырастет revision — сторону 1С надо предупредить.
//
// ЗАПУСКАТЬ --yes ТОЛЬКО ПОСЛЕ ДЕПЛОЯ исправленного бэкенда — иначе версия пересоберётся старым кодом.
// Dry-run читает базу и ничего не пишет.
//
// Usage:
//   npx tsx scripts/rebuild-versions-holiday-lunch-2026-11.ts                  # dry-run: список и дни
//   npx tsx scripts/rebuild-versions-holiday-lunch-2026-11.ts --yes --only=1574  # пилот на одной подаче
//   npx tsx scripts/rebuild-versions-holiday-lunch-2026-11.ts --yes            # пометить все с расхождением
//
// На проде запускать из /opt/fot-build (там лежат src и tsx).

import { query, getPool, closeDb } from '../src/config/postgres.js';
import { LUNCH_FREE_HOLIDAY_FROM } from '../src/services/holiday-lunch.util.js';
import { fetchTimesheetDataForEmployees } from '../src/services/timesheet-export.service.js';
import { markVersionDirtyForOperatorRebuild } from '../src/services/timesheet-version-maintenance.js';
import { moscowTodayIso } from '../src/utils/date.utils.js';

const APPLY = process.argv.includes('--yes');

const ONLY = (() => {
  const arg = process.argv.find(a => a.startsWith('--only='));
  if (!arg) return null;
  const ids = arg.slice('--only='.length).split(',').map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
  return ids.length > 0 ? new Set(ids) : null;
})();

/** Праздники производственного календаря с начала правила по сегодня (МСК). */
const HOLIDAYS_SQL = `
SELECT DISTINCT d::text AS date
  FROM production_calendar pc,
       LATERAL unnest(pc.holidays || pc.mandatory_holidays) AS d
 WHERE d >= $1::date AND d <= $2::date
 ORDER BY 1`;

/** Часы праздничных дней в последней редакции каждой подачи, чей период их содержит. */
const VERSION_DAYS_SQL = `
WITH latest_ver AS (
  SELECT DISTINCT ON (v.approval_id)
         v.approval_id, v.revision, v.payload, v.start_date, v.end_date
    FROM timesheet_versions v
   ORDER BY v.approval_id, v.revision DESC
)
SELECT lv.approval_id::text          AS approval_id,
       lv.revision,
       dep.name                      AS department_name,
       a.start_date::text            AS start_date,
       a.end_date::text              AS end_date,
       a.status,
       (a.unlocked_at IS NOT NULL)   AS unlocked,
       (a.version_dirty_at IS NOT NULL) AS already_dirty,
       (je.emp->'identity'->>'employee_id')::int AS employee_id,
       je.emp->'identity'->>'full_name' AS full_name,
       h.date,
       (je.emp->'days'->h.date->>'hours')::numeric AS hours
  FROM latest_ver lv
  JOIN timesheet_approvals a ON a.id = lv.approval_id
  LEFT JOIN org_departments dep ON dep.id = a.department_id
  JOIN unnest($1::text[]) AS h(date) ON h.date::date BETWEEN lv.start_date AND lv.end_date
  JOIN LATERAL jsonb_array_elements(lv.payload::jsonb->'employees') je(emp) ON (je.emp->'days') ? h.date
 ORDER BY lv.approval_id, h.date, full_name`;

interface IVersionDayRow {
  approval_id: string;
  revision: number;
  department_name: string | null;
  start_date: string;
  end_date: string;
  status: string;
  unlocked: boolean;
  already_dirty: boolean;
  employee_id: number;
  full_name: string | null;
  date: string;
  hours: string | null;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Живые часы дня — тем же вызовом, что собирает редакцию (timesheet-version.service: 'actual', snapshot). */
const loadLiveHours = async (date: string, employeeIds: number[]): Promise<Map<number, number>> => {
  const data = await fetchTimesheetDataForEmployees(
    date.slice(0, 7), employeeIds, 'Версия табеля', { startDate: date, endDate: date }, 'actual', true,
    { rosterMode: 'snapshot' },
  );
  const result = new Map<number, number>();
  for (const employeeId of employeeIds) {
    const hours = data.dataMap.get(employeeId)?.get(date)?.hours;
    result.set(employeeId, typeof hours === 'number' ? round2(hours) : 0);
  }
  return result;
};

async function main(): Promise<void> {
  const holidays = (await query<{ date: string }>(HOLIDAYS_SQL, [LUNCH_FREE_HOLIDAY_FROM, moscowTodayIso()]))
    .map(row => row.date);
  if (holidays.length === 0) {
    console.log('Праздников с начала правила нет — пересобирать нечего.');
    return;
  }
  console.log(`Праздники: ${holidays.join(', ')}`);

  const rows = await query<IVersionDayRow>(VERSION_DAYS_SQL, [holidays]);
  const live = new Map<string, Map<number, number>>();
  for (const date of holidays) {
    const ids = [...new Set(rows.filter(row => row.date === date).map(row => row.employee_id))];
    live.set(date, ids.length > 0 ? await loadLiveHours(date, ids) : new Map());
  }

  const byApproval = new Map<string, { head: IVersionDayRow; diffs: string[] }>();
  for (const row of rows) {
    const was = round2(Number(row.hours ?? 0));
    const now = live.get(row.date)?.get(row.employee_id) ?? 0;
    if (was === now) continue;
    const group = byApproval.get(row.approval_id) ?? { head: row, diffs: [] };
    group.diffs.push(`${row.full_name ?? row.employee_id} ${row.date}: ${was} → ${now}`);
    byApproval.set(row.approval_id, group);
  }

  if (byApproval.size === 0) {
    console.log('Редакции совпадают с живым расчётом — пересобирать нечего.');
    return;
  }

  console.log(`Подач с расхождением в праздничные дни: ${byApproval.size}\n`);
  for (const { head, diffs } of byApproval.values()) {
    const skip = head.status !== 'approved'
      ? ' [ПРОПУСК: не approved]'
      : head.unlocked ? ' [ПРОПУСК: период открыт]'
        : head.already_dirty ? ' [уже помечена]' : '';
    console.log(`  #${head.approval_id} rev.${head.revision} ${head.department_name ?? '—'} `
      + `${head.start_date}–${head.end_date} · ${diffs.length} дн.${skip}`);
    for (const diff of diffs) console.log(`      ${diff}`);
  }

  // Пометку принимают только закрытые утверждённые подачи: открытая соберёт редакцию сама при закрытии.
  const markable = [...byApproval.values()]
    .filter(({ head }) => head.status === 'approved' && !head.unlocked)
    .map(({ head }) => Number(head.approval_id))
    .filter(id => ONLY == null || ONLY.has(id));

  if (ONLY != null) {
    const missing = [...ONLY].filter(id => !markable.includes(id));
    if (missing.length > 0) console.log(`\n--only: не найдены среди подлежащих пометке: ${missing.join(', ')}`);
  }

  if (!APPLY) {
    console.log(`\nDry-run. К пометке готовы ${markable.length} подач. Запуск с --yes пометит их на пересборку.`);
    return;
  }
  if (markable.length === 0) {
    console.log('\nНечего помечать.');
    return;
  }

  await markVersionDirtyForOperatorRebuild(getPool(), markable);
  console.log(`\nПомечено на пересборку: ${markable.length}. Фоновый воркер разберёт их по 20 за тик (60 сек).`);
  console.log('Пока подача помечена, публичный API отвечает 409 TIMESHEET_REBUILD_PENDING — это штатное состояние.');
  console.log('После прогона проверить: version_dirty_at IS NULL и version_rebuild_last_error IS NULL у всех помеченных.');
}

main()
  .catch(err => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
