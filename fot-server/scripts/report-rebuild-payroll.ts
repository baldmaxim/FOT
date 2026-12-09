// Сверка пересборки закрытых подач в деньгах: «было → станет» по людям за месяц (решение пользователя 09.12.2026).
//
// Контекст. Графики правили по 1С задним числом; смены до выкатки хука (07.12) в закрытые основы не попали. Пересборка
// (reconcile-schedule-changes.ts --apply → timesheet-version-rebuild) перепишет основы по нынешним графикам. Прежде чем
// писать, пользователь смотрит, что станет с зарплатой: этот отчёт.
//
// «Было» — расчёт, как в «Расчётах» (getLiveCounterPayouts: сохранённые основы). «Станет» — тот же расчёт, но основы
// месяца сотрудника — черновики пересборки всех его закрытых подач месяца (buildTimesheetPayload +
// buildPayrollBasisDrafts, тем же кодом, что воркер), объединённые по датам (assembleMonthBasis). Условия, доплаты,
// удержания — те же. Доли бригад — по прежней фиксации (после пересборки бригаду фиксируют заново).
//
// Квота Сб/Вс у подач по половинам берётся по сохранённой второй половине: если меняются обе, итог после пересборки
// сверяется повторным прогоном (строка помечена).
//
// Только чтение: каждая подача — в своём снимке БД (runInReadOnlySnapshot), расчёт — без записи (fixBrigades: false).
//
// Usage:
//   npx tsx scripts/report-rebuild-payroll.ts --month=2026-10
//   npx tsx scripts/report-rebuild-payroll.ts --month=2026-10 --employees=932,1599 --out=/tmp/x.xlsx   # лист по людям
//   npx tsx scripts/report-rebuild-payroll.ts --month=2026-10 --json=../temp/x.json

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import ExcelJS from 'exceljs';

import { closeDb, query, runInReadOnlySnapshot } from '../src/config/postgres.js';
import { buildPayrollBasisDrafts, computeBasisHash, type IPayrollBasisDraft } from '../src/services/payroll/payroll-basis.service.js';
import {
  getLiveCounterPayouts,
  getRebuildPreviewPayouts,
  type PayrollCalcWithPreliminary,
} from '../src/services/payroll/payroll-calc.service.js';
import {
  assembleMonthBasis,
  loadMonthBasisSources,
  type IMonthBasisSource,
  type MonthBasis,
} from '../src/services/payroll/payroll-month-basis.service.js';
import { isWorkingDay, loadCalendarMonth, resolveSchedulesForPeriod } from '../src/services/schedule.service.js';
import { buildTimesheetPayload, compareTimesheetVersion } from '../src/services/timesheet-version.service.js';

const MONTH_NAMES = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];

const { values } = parseArgs({ args: process.argv.slice(2), strict: true, options: {
  month: { type: 'string' }, employees: { type: 'string' }, out: { type: 'string' }, json: { type: 'string' },
} });

const MONTH = values.month ?? '';
if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(MONTH)) throw new Error('--month=YYYY-MM обязателен');
const MONTH_START = `${MONTH}-01`;
const MONTH_END = (() => {
  const [y, m] = MONTH.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
})();
const ONLY_EMPLOYEES = (() => {
  if (values.employees === undefined) return null;
  const ids = values.employees.split(',').map(Number);
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('--employees ожидает id сотрудников через запятую');
  return new Set(ids);
})();
const OUT = values.out ? path.resolve(values.out) : null;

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

interface IStoredRow {
  employee_id: number;
  basis_hash: string;
  paid_null: boolean;
  created_at: string;
}

/** Подача месяца после сборки черновиков. */
interface IApprovalResult {
  approvalId: number;
  department: string;
  brigade: boolean;
  newOneCRevision: boolean;
  /** Сотрудник → источник основы месяца из черновика пересборки. */
  sources: Map<number, IMonthBasisSource>;
  /** Сотрудники, чья основа месяца в этой подаче поменяется (другой хэш, нет основы, выбыл). */
  changed: Set<number>;
  /** Сохранённой основе не хватало минут к оплате (до 344), а черновик их пишет. */
  paidAdded: Set<number>;
  /** Дни с минутами к оплате, ставшие 0, по нынешнему графику — выходные. */
  droppedDays: Map<number, string[]>;
  /** Причины строк основы в истории подачи по сотруднику (close/rebuild/backfill/…). */
  reasons: Map<number, Set<string>>;
  storedCreatedAt: Map<number, string>;
}

const datesInclusive = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
};

const isTransient = (err: unknown): boolean => /timeout exceeded when trying to connect|too many active clients|Connection terminated/i
  .test(String((err as Error)?.message ?? err));

const withRetry = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransient(err) || attempt >= 30) throw err;
      console.error(`  ${label}: нет соединения с БД, повтор ${attempt}`);
      await new Promise(resolve => setTimeout(resolve, 10_000));
    }
  }
};

const loadApprovals = () => query<{ id: number }>(
  `SELECT a.id::int AS id
     FROM timesheet_approvals a
    WHERE a.status = 'approved' AND a.unlocked_at IS NULL
      AND a.start_date <= $2::date AND a.end_date >= $1::date
      AND ($3::int[] IS NULL OR EXISTS (
        SELECT 1 FROM timesheet_approval_employees ae WHERE ae.approval_id = a.id AND ae.employee_id = ANY($3::int[])))
    ORDER BY a.start_date, a.id`,
  [MONTH_START, MONTH_END, ONLY_EMPLOYEES ? [...ONLY_EMPLOYEES] : null],
);

/** Черновики пересборки одной подачи за месяц и отличия от сохранённых основ — в своём снимке БД. */
const buildApproval = (id: number) => runInReadOnlySnapshot(async client => {
  const approval = (await client.query<IApprovalRow>(
    `SELECT a.id, a.department_id, a.manager_employee_id, a.start_date::text, a.end_date::text, a.status,
            a.version_dirty_at IS NOT NULL AS pending, d.name AS department, d.kind AS department_kind
       FROM timesheet_approvals a LEFT JOIN org_departments d ON d.id = a.department_id
      WHERE a.id = $1 AND a.status = 'approved' AND a.unlocked_at IS NULL`, [id],
  )).rows[0];
  if (!approval) return { skipped: 'opened' as const };
  if (approval.pending) return { skipped: 'pending' as const };
  const built = await buildTimesheetPayload(client, approval);
  const { reuse, latest } = await compareTimesheetVersion(client, id, built);
  const drafts = (await buildPayrollBasisDrafts(client, built.payload)).filter(draft => draft.month === MONTH_START);
  const stored = (await client.query<IStoredRow>(
    `SELECT DISTINCT ON (employee_id) employee_id, basis_hash, paid_minutes IS NULL AS paid_null,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS created_at
       FROM timesheet_version_payroll_basis
      WHERE version_id = $1 AND month = $2::date
      ORDER BY employee_id, revision DESC`, [latest?.id ?? null, MONTH_START],
  )).rows;
  const reasonRows = (await client.query<{ employee_id: number; reasons: string[] }>(
    `SELECT b.employee_id, array_agg(DISTINCT b.reason) AS reasons
       FROM timesheet_version_payroll_basis b JOIN timesheet_versions v ON v.id = b.version_id
      WHERE v.approval_id = $1 AND b.month = $2::date
      GROUP BY b.employee_id`, [id, MONTH_START],
  )).rows;
  const storedBy = new Map(stored.map(row => [Number(row.employee_id), row]));
  const coverFrom = approval.start_date > MONTH_START ? approval.start_date : MONTH_START;
  const coverTo = approval.end_date < MONTH_END ? approval.end_date : MONTH_END;
  const coverDates = datesInclusive(coverFrom, coverTo);
  const isBrigade = approval.department_kind === 'brigade';

  const result: IApprovalResult = {
    approvalId: id,
    department: approval.department ?? 'личная подача',
    brigade: isBrigade,
    newOneCRevision: !reuse,
    sources: new Map(),
    changed: new Set(),
    paidAdded: new Set(),
    droppedDays: new Map(),
    reasons: new Map(reasonRows.map(row => [Number(row.employee_id), new Set(row.reasons)])),
    storedCreatedAt: new Map(stored.map(row => [Number(row.employee_id), row.created_at])),
  };
  const toSource = (draft: IPayrollBasisDraft): IMonthBasisSource => ({
    basisId: -id,
    versionId: latest?.id ?? 0,
    coverFrom,
    coverTo,
    normDays: draft.normDays,
    normMinutes: draft.normMinutes,
    workdayDates: draft.workdayDates,
    dayoffDates: draft.dayoffDates,
    absenceDays: draft.absenceDays,
    absenceDates: draft.absenceDates,
    overtimeMinutes: draft.overtimeMinutes,
    paidMinutes: draft.paidMinutes,
    normPlan: draft.normPlan ?? null,
    quality: 'materialized',
    departmentId: approval.department_id,
    isBrigade,
    notOwnedDates: coverDates.filter(date => !built.ownsEmployeeDay(draft.employeeId, date)),
  });
  const changedDrafts: IPayrollBasisDraft[] = [];
  for (const draft of drafts) {
    result.sources.set(draft.employeeId, toSource(draft));
    const previous = storedBy.get(draft.employeeId);
    if (previous?.basis_hash === computeBasisHash(draft)) continue;
    result.changed.add(draft.employeeId);
    changedDrafts.push(draft);
    if (previous?.paid_null) result.paidAdded.add(draft.employeeId);
  }
  // Выбыл из подачи: основа была, черновика нет — после пересборки этой подачи в его месяце не будет.
  for (const employeeId of storedBy.keys()) if (!result.sources.has(employeeId)) result.changed.add(employeeId);

  if (changedDrafts.length > 0) {
    const previousPaid = (await client.query<{ employee_id: number; paid_minutes: Record<string, number> | null }>(
      `SELECT DISTINCT ON (employee_id) employee_id, paid_minutes
         FROM timesheet_version_payroll_basis
        WHERE version_id = $1 AND month = $2::date AND employee_id = ANY($3::int[])
        ORDER BY employee_id, revision DESC`, [latest?.id ?? null, MONTH_START, changedDrafts.map(d => d.employeeId)],
    )).rows;
    const schedules = await resolveSchedulesForPeriod(changedDrafts.map(d => ({ id: d.employeeId })), coverFrom, coverTo, client);
    const calendar = await loadCalendarMonth(Number(MONTH.slice(0, 4)), Number(MONTH.slice(5)), client);
    for (const row of previousPaid) {
      const employeeId = Number(row.employee_id);
      const after = result.sources.get(employeeId)?.paidMinutes ?? {};
      const dropped = Object.entries(row.paid_minutes ?? {})
        .filter(([date, minutes]) => {
          const schedule = schedules.get(employeeId)?.get(date);
          return Number(minutes) > 0 && !(Number(after[date]) > 0) && built.ownsEmployeeDay(employeeId, date)
            && schedule !== undefined && !isWorkingDay(schedule, new Date(`${date}T12:00:00`), calendar);
        })
        .map(([date]) => date)
        .sort();
      if (dropped.length) result.droppedDays.set(employeeId, dropped);
    }
  }
  return { result };
});

// ── Деньги ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const kop = (value: string | null | undefined): number => (value === null || value === undefined ? 0 : Math.round(Number(value) * 100));
const rub = (cents: number): number => cents / 100;
const money = (cents: number): string => (cents / 100).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const LINE_LABELS: Record<string, string> = {
  contract: 'оклад', bonus: 'премиальная', overtime: 'переработка', travel: 'проезд', housing: 'проживание',
  supplement: 'доплаты', brigade: 'доля бригады', vacation: 'отпускные', vacation_compensation: 'компенсация отпуска',
  severance: 'выходное пособие',
};

interface ISide {
  state: string;
  reason?: string;
  normDays: number | null;
  normMinutes: number | null;
  workdays: number;
  dayoffs: number;
  paidMinutes: number | null;
  lines: Map<string, number>;
  accrued: number;
  net: number | null;
  brigadeDates: number;
}

const basisNorms = (basis: MonthBasis | null) => (basis && basis.state === 'closed'
  ? { normDays: basis.normDays, normMinutes: basis.normMinutes, paid: basis.paidMinutes === null ? null : Object.values(basis.paidMinutes).reduce((s, v) => s + Number(v), 0) }
  : { normDays: null, normMinutes: null, paid: null });

const sideOf = (calc: PayrollCalcWithPreliminary | undefined, basis: MonthBasis | null): ISide => {
  const norms = basisNorms(basis);
  if (!calc || calc.state === 'not_closed') {
    const reason = calc?.state === 'not_closed' ? calc.reason : 'нет расчёта';
    return { state: 'not_closed', reason, normDays: norms.normDays, normMinutes: norms.normMinutes, workdays: 0, dayoffs: 0, paidMinutes: norms.paid, lines: new Map(), accrued: 0, net: null, brigadeDates: 0 };
  }
  const lines = new Map<string, number>();
  for (const line of calc.lines) lines.set(line.code, (lines.get(line.code) ?? 0) + kop(line.amount));
  return {
    state: calc.state,
    normDays: calc.norm_days,
    normMinutes: norms.normMinutes,
    workdays: calc.worked_days.workday,
    dayoffs: calc.worked_days.dayoff,
    paidMinutes: norms.paid,
    lines,
    accrued: kop(calc.accrued),
    net: calc.net === null ? null : kop(calc.net),
    brigadeDates: calc.day_dates?.brigade_dates.length ?? 0,
  };
};

const hoursText = (minutes: number | null): string => (minutes === null ? '—' : String(Math.round((minutes / 60) * 100) / 100).replace('.', ','));
const arrow = (a: string, b: string): string => (a === b ? b : `${a} → ${b}`);

const compressDates = (dates: readonly string[]): string => {
  const parts: string[] = [];
  let start: string | null = null;
  let prev: string | null = null;
  const fmt = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
  const flush = () => { if (start && prev) parts.push(start === prev ? fmt(start) : `${fmt(start)}–${fmt(prev)}`); };
  for (const date of [...dates].sort()) {
    const next: string | null = prev ? new Date(Date.parse(`${prev}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) : null;
    if (prev && date === next) { prev = date; continue; }
    flush();
    start = date;
    prev = date;
  }
  flush();
  return parts.join(', ');
};

const HEADERS = ['ФИО', 'id', 'Отдел подачи', 'График сейчас (даты)', 'Смена графика после закрытия (когда, кто)',
  'Норма: было → станет', 'Дни оклада / выходы', 'Часы к оплате', 'Что меняется в деньгах', 'К выплате было, ₽',
  'К выплате станет, ₽', 'Разница, ₽', 'Обнулённые дни (по графику выходной)', 'Почему', 'Подачи с отличием',
  'Прошлые исправления', 'Заметки'];

// ── Отчёт ────────────────────────────────────────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const approvals = await withRetry('подачи', loadApprovals);
  console.log(`Месяц ${MONTH}: закрытых подач ${approvals.length}${ONLY_EMPLOYEES ? ` (с сотрудниками ${[...ONLY_EMPLOYEES].join(', ')})` : ''}`);

  const results: IApprovalResult[] = [];
  const skipped: string[] = [];
  const failed: Array<{ approvalId: number; message: string }> = [];
  const batchSize = 3;
  for (let start = 0; start < approvals.length; start += batchSize) {
    const batch = approvals.slice(start, start + batchSize);
    const outcomes = await Promise.allSettled(batch.map(a => withRetry(`подача ${a.id}`, () => buildApproval(a.id))));
    outcomes.forEach((outcome, index) => {
      const approvalId = batch[index].id;
      if (outcome.status === 'rejected') failed.push({ approvalId, message: String(outcome.reason?.message ?? outcome.reason) });
      else if ('skipped' in outcome.value) skipped.push(`${approvalId} (${outcome.value.skipped === 'pending' ? 'ждёт пересборки' : 'открыта'})`);
      else results.push(outcome.value.result);
    });
    if ((start + batch.length) % 30 === 0 || start + batch.length === approvals.length) console.log(`  … ${start + batch.length} из ${approvals.length}`);
  }
  if (failed.length) {
    for (const item of failed) console.error(`  подача ${item.approvalId}: ${item.message}`);
    throw new Error(`Не собрались ${failed.length} подач — отчёт неполный, повторите.`);
  }

  // Сотрудники с отличием хотя бы в одной подаче месяца; «станет» — черновики всех их подач месяца.
  const affected = new Set<number>();
  for (const r of results) for (const id of r.changed) if (!ONLY_EMPLOYEES || ONLY_EMPLOYEES.has(id)) affected.add(id);
  const overrides = new Map<number, IMonthBasisSource[]>();
  for (const id of affected) overrides.set(id, results.flatMap(r => (r.sources.has(id) ? [r.sources.get(id)!] : [])));
  const ids = [...affected].sort((a, b) => a - b);
  console.log(`Сотрудников с отличием основы: ${ids.length}`);

  const before = new Map<number, PayrollCalcWithPreliminary>();
  const after = new Map<number, PayrollCalcWithPreliminary>();
  for (let i = 0; i < ids.length; i += 40) {
    const chunk = ids.slice(i, i + 40);
    for (const [id, calc] of await withRetry('расчёт «было»', () => getLiveCounterPayouts(chunk, MONTH))) before.set(id, calc);
    const chunkOverrides = new Map(chunk.map(id => [id, overrides.get(id) ?? []]));
    for (const [id, calc] of await withRetry('расчёт «станет»', () => getRebuildPreviewPayouts(chunk, MONTH, chunkOverrides))) after.set(id, calc);
  }
  const storedSources = await withRetry('основы', () => loadMonthBasisSources(ids, MONTH));

  const people = await withRetry('сотрудники', () => query<{ id: number; full_name: string; department: string | null }>(
    `SELECT e.id, e.full_name, d.name AS department FROM employees e LEFT JOIN org_departments d ON d.id = e.org_department_id
      WHERE e.id = ANY($1::int[])`, [ids],
  ));
  const personOf = new Map(people.map(p => [Number(p.id), p]));
  const changes = await withRetry('смены графиков', () => query<{ emp: number; at: string; day: string; who: string | null }>(
    `SELECT a.entity_id::int AS emp, to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS at,
            to_char(a.created_at AT TIME ZONE 'Europe/Moscow', 'DD.MM') AS day, p.full_name AS who
       FROM audit_logs a LEFT JOIN user_profiles p ON p.id = a.user_id
      WHERE a.action = 'EMPLOYEE_SCHEDULE_CHANGED' AND a.entity_type = 'employee' AND a.entity_id = ANY($1::text[])
        AND (a.details->>'date' IS NULL OR (a.details->>'date')::date <= $2::date)
      ORDER BY a.created_at`, [ids.map(String), MONTH_END],
  ));
  const scheduleNow = await withRetry('графики', () => resolveSchedulesForPeriod(ids.map(id => ({ id })), MONTH_START, MONTH_END));

  interface IRow { id: number; values: (string | number | null)[]; delta: number; shown: boolean }
  const rows: IRow[] = [];
  let paidOnly = 0;
  const brigadesTouched = new Set<string>();
  for (const id of ids) {
    const mine = results.filter(r => r.changed.has(id) || r.sources.has(id));
    const changedIn = mine.filter(r => r.changed.has(id));
    const period = (() => {
      const calc = after.get(id) ?? before.get(id);
      return calc && calc.state !== 'not_closed' ? { from: calc.period_from, to: calc.period_to } : { from: MONTH_START, to: MONTH_END };
    })();
    const b = sideOf(before.get(id), assembleMonthBasis(storedSources.get(id) ?? [], period));
    const a = sideOf(after.get(id), assembleMonthBasis(overrides.get(id) ?? [], period));
    const bTotal = b.net ?? b.accrued;
    const aTotal = a.net ?? a.accrued;
    const delta = aTotal - bTotal;
    const normChanged = b.normDays !== a.normDays || b.normMinutes !== a.normMinutes;
    const daysChanged = b.workdays !== a.workdays || b.dayoffs !== a.dayoffs;
    const stateChanged = b.state !== a.state;
    const moneyChanged = delta !== 0 || [...new Set([...b.lines.keys(), ...a.lines.keys()])].some(code => (b.lines.get(code) ?? 0) !== (a.lines.get(code) ?? 0));
    const dropped = mine.flatMap(r => r.droppedDays.get(id) ?? []);
    for (const r of changedIn) if (r.brigade) brigadesTouched.add(r.department);
    if (!moneyChanged && !normChanged && !daysChanged && !stateChanged && dropped.length === 0) { paidOnly += 1; continue; }

    const sinceClose = mine.map(r => r.storedCreatedAt.get(id)).filter((x): x is string => Boolean(x)).sort()[0] ?? null;
    const myChanges = changes.filter(c => Number(c.emp) === id && (sinceClose === null || c.at > sinceClose));
    const changeText = [...new Map(myChanges.map(c => [`${c.day}|${c.who ?? ''}`, `${c.day} ${c.who ?? '—'}`])).values()]
      .join('; ');
    const byName = new Map<string, string[]>();
    for (const [date, schedule] of scheduleNow.get(id) ?? []) {
      const list = byName.get(schedule.name ?? 'без названия') ?? [];
      list.push(date);
      byName.set(schedule.name ?? 'без названия', list);
    }
    const scheduleText = [...byName].map(([name, dates]) => `${name} (${compressDates(dates)})`).join('; ');
    const codes = [...new Set([...b.lines.keys(), ...a.lines.keys()])];
    const moneyText = codes
      .filter(code => (b.lines.get(code) ?? 0) !== (a.lines.get(code) ?? 0))
      .map(code => `${LINE_LABELS[code] ?? code} ${money(b.lines.get(code) ?? 0)} → ${money(a.lines.get(code) ?? 0)}`)
      .join('; ');
    const reasons = new Set(mine.flatMap(r => [...(r.reasons.get(id) ?? [])]));
    const fixes = [...reasons].filter(reason => reason !== 'close' && reason !== 'rebuild');
    const why = myChanges.length > 0 ? 'график сменён после закрытия'
      : normChanged ? 'норма другая без смены назначения (шаблон графика, календарь, месяц приёма)'
        : daysChanged ? 'раскладка дней: квота Сб/Вс, «УУ» в выходной'
          : stateChanged ? 'расчёт закрылся / раскрылся' : 'часы дней';
    const notes = [
      a.brigadeDates > 0 || b.brigadeDates > 0 ? 'бригада: доля — по прежней фиксации, пересчитается при фиксации' : '',
      changedIn.length > 1 ? 'меняются обе половины — квоту сверить повторным прогоном' : '',
      b.state === 'not_closed' ? `было: не посчитан (${b.reason})` : '',
      a.state === 'not_closed' ? `станет: не посчитан (${a.reason})` : '',
      b.net === null || a.net === null ? 'итог без «К выплате» — начислено' : '',
    ].filter(Boolean).join('; ');
    const person = personOf.get(id);
    rows.push({
      id,
      delta,
      shown: true,
      values: [
        person?.full_name ?? `#${id}`,
        id,
        [...new Set(mine.map(r => r.department))].join(', '),
        scheduleText,
        changeText,
        arrow(`${b.normDays ?? '—'} дн. / ${hoursText(b.normMinutes)} ч`, `${a.normDays ?? '—'} дн. / ${hoursText(a.normMinutes)} ч`),
        arrow(`${b.workdays} / ${b.dayoffs}`, `${a.workdays} / ${a.dayoffs}`),
        arrow(hoursText(b.paidMinutes), hoursText(a.paidMinutes)),
        moneyText,
        rub(bTotal),
        rub(aTotal),
        rub(delta),
        compressDates(dropped),
        why,
        changedIn.map(r => `${r.approvalId}${r.newOneCRevision ? ' (1С: новая редакция)' : ''}`).join(', '),
        fixes.length ? `в истории основы: ${fixes.join(', ')} — проверить, что правка не откатится` : '',
        notes,
      ],
    });
  }
  rows.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || String(x.values[0]).localeCompare(String(y.values[0]), 'ru'));

  const plus = rows.filter(r => r.delta > 0);
  const minus = rows.filter(r => r.delta < 0);
  const changedApprovals = results.filter(r => [...r.changed].some(id => affected.has(id)));
  const onlySet = new Set(changedApprovals.map(r => r.approvalId));
  // Вторая половина месяца тех же людей — в тот же набор: пересборка сама её не пометит (квота — только при закрытии).
  for (const r of results) if ([...r.sources.keys()].some(id => affected.has(id))) onlySet.add(r.approvalId);
  const summary = [
    `Пересборка закрытых подач по нынешним графикам — ${MONTH_NAMES[Number(MONTH.slice(5)) - 1]} ${MONTH.slice(0, 4)}. Отчёт только читает БД, сформирован ${new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК.`,
    `Подач: ${results.length}, с отличиями ${changedApprovals.length} (новая редакция табеля 1С — ${changedApprovals.filter(r => r.newOneCRevision).length}). Сотрудников с отличием основы: ${ids.length}.`,
    `Меняется сумма или норма/дни: ${rows.length} чел. — больше у ${plus.length} (+${money(plus.reduce((s, r) => s + r.delta, 0))} ₽), меньше у ${minus.length} (${money(minus.reduce((s, r) => s + r.delta, 0))} ₽), сумма та же у ${rows.length - plus.length - minus.length}.`,
    `Без изменения суммы, нормы и дней (дописываются минуты к оплате или детали основы): ${paidOnly} чел. — в таблице не показаны.`,
    `Бригады с изменением: ${brigadesTouched.size ? [...brigadesTouched].join(', ') : 'нет'} — после пересборки выработку зафиксировать заново.`,
    `Набор для --only (обе половины месяца этих людей): ${[...onlySet].sort((x, y) => x - y).join(',')}`,
    skipped.length ? `Пропущены: ${skipped.join(', ')}` : '',
  ].filter(Boolean);
  summary.forEach(line => console.log(line));

  for (const row of rows.slice(0, 40)) {
    const [name, id, , , changed, norm, days, , moneyText, , , delta] = row.values;
    console.log(`  ${name} (${id}) · ${delta} ₽ · норма ${norm} · дни ${days}${changed ? ` · график: ${changed}` : ''}${moneyText ? ` · ${moneyText}` : ''}`);
  }
  if (rows.length > 40) console.log(`  … ещё ${rows.length - 40}`);

  if (OUT) await writeWorkbook(OUT, summary, rows);
  if (values.json) {
    const out = path.resolve(values.json);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ month: MONTH, summary, onlySet: [...onlySet].sort((x, y) => x - y),
      rows: rows.map(r => Object.fromEntries(HEADERS.map((h, i) => [h, r.values[i]]))) }, null, 2), { mode: 0o600 });
    console.log(`JSON: ${out}`);
  }
}

const writeWorkbook = async (
  out: string,
  summary: readonly string[],
  rows: ReadonlyArray<{ values: (string | number | null)[]; delta: number }>,
): Promise<void> => {
  const workbook = new ExcelJS.Workbook();
  const widths = [32, 7, 26, 40, 26, 24, 16, 14, 48, 15, 15, 13, 22, 34, 26, 30, 40];
  const sheet = workbook.addWorksheet('По людям');
  summary.forEach((line, index) => {
    sheet.getCell(index + 1, 1).value = line;
    if (index === 0) sheet.getCell(index + 1, 1).font = { bold: true, size: 12 };
  });
  const headerIndex = summary.length + 2;
  const header = sheet.getRow(headerIndex);
  HEADERS.forEach((title, index) => {
    const cell = header.getCell(index + 1);
    cell.value = title;
    cell.font = { bold: true };
    cell.alignment = { wrapText: true, vertical: 'middle' };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
    sheet.getColumn(index + 1).width = widths[index];
  });
  rows.forEach((row, index) => {
    const excelRow = sheet.getRow(headerIndex + 1 + index);
    row.values.forEach((value, col) => {
      const cell = excelRow.getCell(col + 1);
      cell.value = value;
      cell.alignment = { wrapText: true, vertical: 'top' };
      if (col >= 9 && col <= 11) cell.numFmt = '#,##0.00';
    });
    if (row.delta !== 0) {
      excelRow.getCell(12).font = { bold: true, color: { argb: row.delta > 0 ? 'FF1B7F3A' : 'FFB3261E' } };
    }
  });
  sheet.views = [{ state: 'frozen', ySplit: headerIndex, xSplit: 1 }];
  sheet.autoFilter = { from: { row: headerIndex, column: 1 }, to: { row: headerIndex + Math.max(rows.length, 1), column: HEADERS.length } };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await workbook.xlsx.writeFile(out);
  fs.chmodSync(out, 0o600);
  console.log(`\nxlsx: ${out}`);
};

main()
  .catch(err => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
