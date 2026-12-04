// Догоняющий пересчёт закрытых подач после смены графика задним числом (решение пользователя 04.12.2026).
//
// Контекст. Основа расчёта зарплаты и редакция для 1С снимаются при закрытии табеля — по графику на тот момент.
// Графики меняют и после закрытия (Фролов, 04.12: «6+0» → «Для студентов» с января; Акчай, 01.12: «ЛИНИЯ» удалена,
// с 01.11 график по умолчанию). С выкаткой schedule-change-reconcile.ts такие смены сами помечают подачи; этот скрипт
// догоняет уже сделанные — и любые другие, которых хук не видит (ручной SQL, перевод между объектами).
//
// По каждой закрытой утверждённой подаче с октября 2026 (SCHEDULE_RECALC_FROM) собирает редакцию и основу тем же кодом,
// что и пересборка (buildTimesheetPayload, buildPayrollBasisDrafts), и сравнивает с последними: хэш редакции (будет ли
// новая редакция для 1С) и хэш основы по сотруднику и месяцу. Нынешние графики верны, в том числе сменённые задним
// числом (решение пользователя 04.12.2026).
//
// Вывод — по людям: норма, часы к оплате, дни оклада, выходы, переработка «было → стало»; отдельно — дни, которые
// стали 0 (по новому графику выходной: период закрыт, согласовать некому), и правки часов, ставшие переработкой.
//
// Dry-run (по умолчанию) — только чтение, в снимке БД. --apply помечает подачи с отличиями
// (markVersionDirtyForOperatorRebuild), пересобирает их фоновый воркер timesheet-version-rebuild.service (по 20 за
// тик, 60 с). Пока подача помечена, публичный API отвечает 409 TIMESHEET_REBUILD_PENDING — штатное состояние.
// Повторный запуск после пересборки — 0 отличий.
//
// ЗАПУСКАТЬ --apply ТОЛЬКО ПОСЛЕ ДЕПЛОЯ бэкенда с правилом «УУ» в квоте и хуком смены графика.
//
// Usage:
//   npx tsx scripts/reconcile-schedule-changes.ts                          # dry-run
//   npx tsx scripts/reconcile-schedule-changes.ts --only=2417,2418         # только эти подачи
//   npx tsx scripts/reconcile-schedule-changes.ts --json=../temp/x.json    # отличия ещё и в JSON
//   npx tsx scripts/reconcile-schedule-changes.ts --apply                  # пометить подачи с отличиями
//
// На проде запускать из /opt/fot-build (там лежат src и tsx).

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { closeDb, getPool, query, runInReadOnlySnapshot } from '../src/config/postgres.js';
import { computeBasisHash, buildPayrollBasisDrafts, type IPayrollBasisDraft } from '../src/services/payroll/payroll-basis.service.js';
import { SCHEDULE_RECALC_FROM_DATE } from '../src/services/schedule-change-reconcile.js';
import { markVersionDirtyForOperatorRebuild } from '../src/services/timesheet-version-maintenance.js';
import { buildTimesheetPayload, compareTimesheetVersion } from '../src/services/timesheet-version.service.js';
import { getDayNormHours, isWorkingDay, loadCalendarMonth, resolveSchedulesForPeriod } from '../src/services/schedule.service.js';

const { values } = parseArgs({ args: process.argv.slice(2), options: {
  apply: { type: 'boolean' }, only: { type: 'string' }, json: { type: 'string' },
} });
const APPLY = values.apply;

const ONLY = (() => {
  if (values.only === undefined) return null;
  const ids = values.only.split(',').map(Number);
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('--only ожидает положительные id подач через запятую');
  return [...new Set(ids)];
})();

const JSON_OUT = values.json;

interface IApprovalRow {
  id: number;
  department_id: string | null;
  manager_employee_id: number | null;
  start_date: string;
  end_date: string;
  status: string;
  department: string | null;
  department_kind: string | null;
  pending: boolean;
}

interface IStoredBasis {
  employee_id: number;
  month: string;
  basis_hash: string;
  norm_days: number | null;
  norm_minutes: number | null;
  workday_dates: string[];
  dayoff_dates: string[];
  overtime_minutes: Record<string, number> | null;
  paid_minutes: Record<string, number> | null;
}

interface IBasisSide {
  normDays: number | null;
  normHours: number | null;
  paidHours: number | null;
  workdays: number;
  dayoffs: number;
  overtimeHours: number;
}

interface IDiffRow {
  approvalId: number;
  department: string;
  brigade: boolean;
  period: string;
  employeeId: number;
  fullName: string;
  month: string;
  before: IBasisSide | null;
  after: IBasisSide | null;
  newOneCRevision: boolean;
  /** Дни, которые к оплате были, а стали 0 (по новому графику — выходной без согласования). */
  droppedDays: string[];
  correctionsAbovePlan: Array<{ date: string; correctedHours: number; planHours: number }>;
}

const sum = (record: Record<string, number> | null | undefined): number => (
  Object.values(record ?? {}).reduce((total, value) => total + Number(value), 0)
);

const hours = (minutes: number): number => Math.round((minutes / 60) * 100) / 100;

const sideOfStored = (row: IStoredBasis): IBasisSide => ({
  normDays: row.norm_days,
  normHours: row.norm_minutes === null ? null : hours(Number(row.norm_minutes)),
  paidHours: row.paid_minutes == null ? null : hours(sum(row.paid_minutes)),
  workdays: row.workday_dates.length,
  dayoffs: row.dayoff_dates.length,
  overtimeHours: hours(sum(row.overtime_minutes)),
});

const sideOfDraft = (draft: IPayrollBasisDraft): IBasisSide => ({
  normDays: draft.normDays,
  normHours: draft.normMinutes === null ? null : hours(draft.normMinutes),
  paidHours: hours(sum(draft.paidMinutes)),
  workdays: draft.workdayDates.length,
  dayoffs: draft.dayoffDates.length,
  overtimeHours: hours(sum(draft.overtimeMinutes)),
});

const fmt = (value: number | null | undefined): string => (value === null || value === undefined ? '—' : String(value).replace('.', ','));

const arrow = (before: number | null | undefined, after: number | null | undefined): string => (
  before === after ? fmt(after) : `${fmt(before)} → ${fmt(after)}`
);

const loadApprovals = async () => query<{ id: number }>(
  `SELECT a.id::int AS id
     FROM timesheet_approvals a
    WHERE a.status = 'approved' AND a.unlocked_at IS NULL
      AND a.end_date >= $1::date
      AND ($2::int[] IS NULL OR a.id = ANY($2::int[]))
    ORDER BY a.start_date, a.id`,
  [SCHEDULE_RECALC_FROM_DATE, ONLY],
);

/** Одна подача в своём снимке БД: построить редакцию и основу, сравнить с сохранёнными. */
const compareApproval = async (id: number) => (
  runInReadOnlySnapshot(async client => {
    const approval = (await client.query<IApprovalRow>(
      `SELECT a.id, a.department_id, a.manager_employee_id, a.start_date::text, a.end_date::text, a.status,
              a.version_dirty_at IS NOT NULL AS pending, d.name AS department, d.kind AS department_kind
         FROM timesheet_approvals a LEFT JOIN org_departments d ON d.id = a.department_id
        WHERE a.id = $1 AND a.status = 'approved' AND a.unlocked_at IS NULL`, [id],
    )).rows[0];
    if (!approval || approval.pending) return { skipped: approval ? 'pending' : 'opened' } as const;
    const built = await buildTimesheetPayload(client, approval);
    const { payload } = built;
    const { reuse, latest } = await compareTimesheetVersion(client, id, built);
    const contentChanged = !reuse;
    const drafts = await buildPayrollBasisDrafts(client, payload);
    const stored = (await client.query<IStoredBasis>(
      `SELECT DISTINCT ON (employee_id, month)
              employee_id, to_char(month, 'YYYY-MM-DD') AS month, basis_hash, norm_days, norm_minutes,
              workday_dates::text[] AS workday_dates, dayoff_dates::text[] AS dayoff_dates,
              overtime_minutes, paid_minutes
         FROM timesheet_version_payroll_basis
        WHERE version_id = $1
        ORDER BY employee_id, month, revision DESC`,
      [latest?.id ?? null],
    )).rows;
    const storedByKey = new Map(stored.map(row => [`${Number(row.employee_id)}|${row.month}`, row]));
    const employees = new Map(payload.employees.map(e => [e.identity.employee_id, e]));
    const changedDrafts = drafts.filter(draft => storedByKey.get(`${draft.employeeId}|${draft.month}`)?.basis_hash !== computeBasisHash(draft));
    const schedules = await resolveSchedulesForPeriod(changedDrafts.map(d => ({ id: d.employeeId })), approval.start_date, approval.end_date, client);
    const calendars = new Map<string, Awaited<ReturnType<typeof loadCalendarMonth>>>();
    for (const month of new Set(changedDrafts.map(d => d.month))) {
      const [year, mon] = month.split('-').map(Number);
      calendars.set(month, await loadCalendarMonth(year, mon, client));
    }
    const rows: IDiffRow[] = [];
    const submission = {
      approvalId: approval.id,
      department: approval.department ?? 'личная подача',
      brigade: approval.department_kind === 'brigade',
      period: `${approval.start_date}…${approval.end_date}`,
      newOneCRevision: contentChanged,
    };
    for (const draft of changedDrafts) {
      const previous = storedByKey.get(`${draft.employeeId}|${draft.month}`);
      const employee = employees.get(draft.employeeId);
      const calendar = calendars.get(draft.month) ?? null;
      const scheduleOf = (date: string) => schedules.get(draft.employeeId)?.get(date);
      const beforePaid = previous?.paid_minutes ?? {};
      const droppedDays = Object.keys(beforePaid)
        .filter(date => {
          const schedule = scheduleOf(date);
          return beforePaid[date] > 0 && !(draft.paidMinutes[date] > 0) && built.ownsEmployeeDay(draft.employeeId, date)
            && schedule && !isWorkingDay(schedule, new Date(date + 'T12:00:00'), calendar);
        })
        .sort();
      const correctionsAbovePlan = Object.entries(employee?.days ?? {}).flatMap(([date, day]) => {
        const schedule = scheduleOf(date);
        if (!schedule || !day.hours_overridden || !date.startsWith(draft.month.slice(0, 7))) return [];
        const planHours = getDayNormHours(schedule, new Date(date + 'T12:00:00'), calendar);
        return day.hours > planHours ? [{ date, planHours, correctedHours: day.hours }] : [];
      });
      rows.push({
        ...submission,
        employeeId: draft.employeeId,
        fullName: employee?.identity.full_name ?? '',
        month: draft.month.slice(0, 7),
        before: previous ? sideOfStored(previous) : null,
        after: sideOfDraft(draft),
        droppedDays,
        correctionsAbovePlan,
      });
    }
    if (contentChanged && latest) {
      const keys = new Set(drafts.map(draft => `${draft.employeeId}|${draft.month}`));
      const removed = stored.filter(row => !keys.has(`${row.employee_id}|${row.month}`));
      if (removed.length) {
        const oldEmployees = (await client.query<{ id: number; name: string }>(
          `SELECT (e->'identity'->>'employee_id')::int AS id, e->'identity'->>'full_name' AS name
             FROM timesheet_versions v, jsonb_array_elements(v.payload->'employees') e WHERE v.id = $1`, [latest.id],
        )).rows;
        const names = new Map(oldEmployees.map(e => [e.id, e.name]));
        for (const row of removed) rows.push({
          ...submission, employeeId: Number(row.employee_id), fullName: names.get(Number(row.employee_id)) ?? '',
          month: row.month.slice(0, 7), before: sideOfStored(row), after: null, droppedDays: [], correctionsAbovePlan: [],
        });
      }
    }
    return { contentChanged, rows, department: approval.department, brigade: approval.department_kind === 'brigade',
      missingSnapshot: Boolean(reuse?.addObjects || reuse?.addManagers) };
  })
);

async function main(): Promise<void> {
  const approvals = await loadApprovals();
  console.log(`Закрытых подач с ${SCHEDULE_RECALC_FROM_DATE}${ONLY ? ` (только ${ONLY.join(', ')})` : ''}: ${approvals.length}`);

  const diffs: IDiffRow[] = [];
  const changedApprovals = new Set<number>();
  const contentChanged = new Set<number>();
  const brigades = new Set<string>();
  const pending: number[] = [];
  const reopened: number[] = [];
  const failed: Array<{ approvalId: number; message: string }> = [];
  // Независимые снимки. Ограничиваем число одновременных соединений и сохраняем порядок отчёта.
  const batchSize = 3;
  for (let start = 0; start < approvals.length; start += batchSize) {
    const batch = approvals.slice(start, start + batchSize);
    const results = await Promise.allSettled(batch.map(a => compareApproval(a.id)));
    for (const [index, outcome] of results.entries()) {
      const approval = batch[index];
      if (outcome.status === 'rejected') {
        failed.push({ approvalId: approval.id, message: String(outcome.reason?.message ?? outcome.reason) });
        continue;
      }
      const result = outcome.value;
      if (result.skipped) {
        (result.skipped === 'pending' ? pending : reopened).push(approval.id);
      } else {
        if (result.contentChanged) {
          contentChanged.add(approval.id);
          if (result.brigade && result.department) brigades.add(result.department);
        }
        if (result.contentChanged || result.missingSnapshot || result.rows.length > 0) changedApprovals.add(approval.id);
        diffs.push(...result.rows);
      }
    }
    if ((start + batch.length) % 20 === 0 || start + batch.length === approvals.length) {
      console.log(`  … ${start + batch.length} из ${approvals.length}`);
    }
  }

  const byPerson = [...diffs].sort((a, b) => a.fullName.localeCompare(b.fullName, 'ru') || a.month.localeCompare(b.month));
  console.log(`\nПодач с отличиями: ${changedApprovals.size} (новая редакция для 1С — ${contentChanged.size}), строк по людям: ${diffs.length}`);
  for (const row of byPerson) {
    const b = row.before;
    const a = row.after;
    console.log(
      `${row.fullName || `#${row.employeeId}`} · ${row.month} · подача ${row.approvalId} (${row.department}${row.brigade ? ', бригада' : ''})`
      + ` · норма ${arrow(b?.normHours, a?.normHours)} ч · к оплате ${arrow(b?.paidHours, a?.paidHours)} ч`
      + ` · норма дней ${arrow(b?.normDays, a?.normDays)} · дни оклада ${arrow(b?.workdays, a?.workdays)} · выходы ${arrow(b?.dayoffs, a?.dayoffs)}`
      + ` · переработка ${arrow(b?.overtimeHours, a?.overtimeHours)} ч · 1С: ${row.newOneCRevision ? 'новая редакция' : 'без изменений'}`
      + (b ? '' : ' · основы не было') + (a ? '' : ' · выбыл из подачи'),
    );
  }

  const dropped = byPerson.filter(row => row.droppedDays.length > 0);
  console.log(`\nДни, которые стали нулевыми и по текущему графику являются выходными: ${dropped.length} строк`);
  for (const row of dropped) {
    console.log(`  ${row.fullName} · ${row.month}: ${row.droppedDays.map(date => date.slice(8, 10) + '.' + date.slice(5, 7)).join(', ')}`);
  }

  const overtime = byPerson.filter(row => row.correctionsAbovePlan.length > 0);
  console.log(`\nПравки часов сверх текущего графика (до месячного расчёта переработки): ${overtime.length} строк`);
  for (const row of overtime) {
    console.log(`  ${row.fullName}: ${row.correctionsAbovePlan.map(d => `${d.date} — ${fmt(d.correctedHours)} ч при норме ${fmt(d.planHours)} ч`).join(', ')}`);
  }

  if (contentChanged.size) console.log(`Новая редакция для 1С у подач: ${[...contentChanged].join(', ')}`);
  if (brigades.size > 0) {
    console.log(`\nБригады с новой редакцией (зафиксированный расчёт выработки пересчитается): ${[...brigades].join(', ')}`);
  }
  if (pending.length) console.log(`Уже ждут пересборки: ${pending.join(', ')}`);
  if (reopened.length) console.log(`Открылись во время сверки: ${reopened.join(', ')}`);

  if (failed.length > 0) {
    console.log(`\nНе собрались (${failed.length}):`);
    for (const item of failed) console.log(`  подача ${item.approvalId}: ${item.message}`);
  }

  if (JSON_OUT) {
    const out = path.resolve(JSON_OUT);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ approvals: approvals.length, changed: [...changedApprovals],
      newOneCRevisions: [...contentChanged], brigades: [...brigades], pending, reopened, diffs, failed }, null, 2), { mode: 0o600 });
    console.log(`\nJSON: ${out}`);
  }

  if (failed.length > 0) throw new Error('Сверка неполная. Повторите её после исправления ошибок.');
  if (!APPLY) {
    console.log('\nDry-run: ничего не записано. --apply помечает подачи с отличиями на пересборку.');
    return;
  }
  const markable = [...changedApprovals];
  if (markable.length === 0) {
    console.log('\nНечего помечать.');
    return;
  }
  const marked = await markVersionDirtyForOperatorRebuild(getPool(), markable, { onlyClean: true });
  console.log(`\nПомечено на пересборку: ${marked.length}. Воркер разберёт их по 20 за тик (60 с).`);
  console.log('После прогона: version_dirty_at IS NULL и version_rebuild_last_error IS NULL у помеченных, повторный dry-run — 0 отличий.');
}

main()
  .catch(err => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
