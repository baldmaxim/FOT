/**
 * «Питание на участок» (миграция 404): превью документа по дням участка — строки рабочих, отказы, предупреждения,
 * доли и хеш. Одна сборка для окна (снимок только для чтения) и для сохранения (транзакция записи): всё читается через
 * exec, из прежнего превью ничего не берётся.
 */
import type { DbExecutor } from '../config/postgres.js';
import { staffDeductionMonthRefusal } from '../controllers/staff-deduction-input.js';
import { CONTRACTOR_ROOT_NAME } from '../config/contractor.js';
import { effectiveDepartmentSql } from './employees-export.service.js';
import type { IBrigadeApprovalRow } from './payroll/brigade-salary-source.service.js';
import { payrollContractorDeptsCte } from './payroll/payroll-registry-scope.service.js';
import { needsSummaryCalc } from './payroll/payroll-summary-calc.rules.js';
import {
  siteOnObject,
  type ISiteDays,
  type ISiteDaysByObject,
  type ISiteObject,
} from './staff-deduction-distribution-days.service.js';
import {
  kopecksToAmount,
  previewHash,
  SPLIT_REFUSAL_MESSAGES,
  splitByDays,
  type IDistributionRequest,
} from './staff-deduction-distribution.split.js';

/** Статья 1С «Питание» (payroll_paid_amounts.item_code): загружена — «Свод» показал бы 1С, а «Расчёты» — нашу сумму. */
const MEALS_ITEM = 'meals';

const MONTHS_NOMINATIVE = [
  'январь', 'февраль', 'март', 'апрель', 'май', 'июнь',
  'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь',
] as const;

/** «2026-11» → «ноябрь 2026». */
export const monthTitle = (month: string): string => `${MONTHS_NOMINATIVE[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

/** Строка рабочего в окне. */
export interface IDistributionRow {
  employee_id: number;
  full_name: string;
  /** YYYY-MM-DD у уволенного; работает — null. */
  dismissal_date: string | null;
  days: number;
  /** {id бригады: дни}. */
  brigade_days: Record<string, number>;
  transfers_check: boolean;
  /** Убран крестиком: в делёж не входит. */
  excluded: boolean;
  /** Почему удержание не добавить; можно — null. Сохранение — только когда таких строк среди участников нет. */
  refusal: string | null;
  /** Доля «150.00»; убран, суммы нет или делёж не вышел — null. */
  amount: string | null;
  /** Правка документа: строка этого человека сейчас; нет — null. */
  previous: { amount: string; days: number } | null;
}

/** Выбывает при правке: строка документа есть, в новом расчёте человека нет. */
export interface IDistributionRemovedRow {
  employee_id: number;
  full_name: string;
  amount: string;
  days: number;
}

export interface IDistributionPreview {
  /** YYYY-MM. */
  month: string;
  kind: { id: number; name: string };
  supervisor: { employee_id: number; full_name: string };
  brigades: Array<{ id: string; name: string }>;
  /** Объекты бригад за месяц с днями (406) — выбор «Объекта»; по убыванию дней. */
  objects: ISiteObject[];
  /** Объект расчёта: делится по дням только на нём; у бригад нет дней на объектах — null. */
  object_id: string | null;
  object_name: string | null;
  rows: IDistributionRow[];
  removed: IDistributionRemovedRow[];
  /** Σ дней участников (без убранных). */
  total_days: number;
  /** Сумма участка «397650.00»; не задана — null. */
  total_amount: string | null;
  /** ≈ сумма за день (для подписи); нет суммы или дней — null. */
  per_day: string | null;
  /** Делёж не вышел (нет дней, меньше копейки); иначе null. */
  split_error: string | null;
  /** Участников с отказом. */
  refused_count: number;
  /** Хеш того, что запишется; суммы нет или делёж не вышел — null (сохранить нельзя). */
  preview_hash: string | null;
  warnings: string[];
  /** Момент снимка (ISO). */
  calculated_at: string;
}

export interface IPreviewParams {
  month: string;
  kind: { id: number; name: string };
  supervisor: { employee_id: number; full_name: string };
  brigade_ids: readonly string[];
  excluded_employee_ids: readonly number[];
  /** Копейки; не задана — null. */
  total_kopecks: bigint | null;
  /** Правка: документ (его строки — «было», его же «Питание» не предупреждение). */
  distribution_id: number | null;
  /** Объект (406): в превью null — объект с наибольшим числом дней; в делёже и хешах — выбранный. */
  object_id: string | null;
}

interface IStateRow {
  id: number;
  employment_status: string | null;
  is_archived: boolean;
  is_contractor: boolean;
  dismissal_date: string | null;
  hire_date: string | null;
}

/**
 * Отказы сотрудникам за month (YYYY-MM) — те же правила, что у одиночного «Добавить» (staffDeductionAddRefusal), плюс
 * загруженная статья 1С «Питание»: работающий или уволенный не позже месяца увольнения, не раньше месяца приёма, не
 * архив, не подрядчик, зарплата месяца не из 1С. Двумя запросами на всех, через exec (и корень подрядчиков — снимком).
 * Можно — нет ключа.
 */
export const distributionRefusals = async (
  exec: DbExecutor,
  employeeIds: readonly number[],
  month: string,
): Promise<Map<number, string>> => {
  const result = new Map<number, string>();
  if (employeeIds.length === 0) return result;
  const states = (await exec.query<IStateRow>(
    `WITH contractor_root AS (
       SELECT id FROM org_departments WHERE lower(name) = lower($2) AND is_active = true LIMIT 1
     ),
     ${payrollContractorDeptsCte('(SELECT id FROM contractor_root)')}
     SELECT e.id, e.employment_status, (e.is_archived IS TRUE) AS is_archived,
            EXISTS (SELECT 1 FROM contractor_depts c WHERE c.id = ${effectiveDepartmentSql('e')}) AS is_contractor,
            to_char(e.dismissal_date, 'YYYY-MM-DD') AS dismissal_date,
            to_char(e.hire_date, 'YYYY-MM-DD') AS hire_date
       FROM employees e
      WHERE e.id = ANY($1::int[])`,
    [employeeIds, CONTRACTOR_ROOT_NAME],
  )).rows;
  const paid = (await exec.query<{ employee_id: number; item: string }>(
    `SELECT employee_id, item_code AS item
       FROM payroll_paid_amounts
      WHERE employee_id = ANY($1::int[]) AND month = ($2 || '-01')::date`,
    [employeeIds, month],
  )).rows;
  const paidByEmployee = new Map<number, Map<string, string>>();
  for (const row of paid) {
    const items = paidByEmployee.get(Number(row.employee_id)) ?? new Map<string, string>();
    items.set(row.item, '');
    paidByEmployee.set(Number(row.employee_id), items);
  }
  const stateById = new Map(states.map(state => [Number(state.id), state]));
  for (const id of employeeIds) {
    const state = stateById.get(id);
    const refusal = !state ? 'Сотрудник не найден'
      : state.is_archived || (state.employment_status !== 'active' && state.employment_status !== 'fired')
        ? 'В архиве — удержание не добавить'
        : state.is_contractor ? 'Подрядчик — удержание не добавить'
          : staffDeductionMonthRefusal(state, month)
            ?? (!needsSummaryCalc(paidByEmployee.get(id)) ? `Зарплата за ${monthTitle(month)} уже загружена из 1С` : null)
            ?? (paidByEmployee.get(id)?.has(MEALS_ITEM) ? `Питание за ${monthTitle(month)} уже загружено из 1С` : null);
    if (refusal) result.set(id, refusal);
  }
  return result;
};

const APPROVAL_STATUS_TEXT: Record<string, string> = {
  draft: 'черновик',
  submitted: 'на согласовании',
  approved: 'утверждён',
  rejected: 'отклонён',
  returned: 'возвращён',
};

/** «01–15.11, 20–30.11». */
const formatRanges = (ranges: ReadonlyArray<{ start_date: string; end_date: string }>): string => ranges
  .map(range => (range.start_date === range.end_date
    ? `${range.start_date.slice(8, 10)}.${range.start_date.slice(5, 7)}`
    : `${range.start_date.slice(8, 10)}–${range.end_date.slice(8, 10)}.${range.end_date.slice(5, 7)}`))
  .join(', ');

const approvalsText = (approvals: readonly IBrigadeApprovalRow[]): string => {
  if (approvals.length === 0) return 'не подан';
  return [...new Set(approvals.map(row => {
    const text = APPROVAL_STATUS_TEXT[row.status] ?? row.status;
    return row.status === 'approved' && row.unlocked ? `${text}, но разблокирован` : text;
  }))].join(', ');
};

/** Подпись суммы: «397 650,00 ₽». */
const formatRub = (amount: string): string => {
  const [whole, fraction] = amount.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${fraction} ₽`;
};

interface IPreviousRow {
  employee_id: number;
  full_name: string;
  amount: string;
  worked_days: number;
}

/**
 * Предупреждения (не запрет): табель бригады за месяц не утверждён (считаем по текущему); «Питание» этим бригадам на
 * этом объекте за месяц уже внесено другим документом;
 * у рабочих уже есть «Питание» за месяц (только действующие, свой документ не считается); «К выплате» уже согласовано
 * (391) или «Остаток» отправлен в 1С (394) — пересчёт изменит остаток.
 */
const buildWarnings = async (
  exec: DbExecutor,
  site: ISiteDays,
  params: IPreviewParams,
  participantIds: readonly number[],
  touchedIds: readonly number[],
): Promise<string[]> => {
  const warnings: string[] = [];
  for (const brigade of site.brigades) {
    if (brigade.closure.closed) continue;
    warnings.push(`${brigade.name}: табель не утверждён (${approvalsText(brigade.approvals)}, `
      + `${formatRanges(brigade.closure.open_ranges)}) — дни по текущему табелю; если табель поправят, пересчитайте `
      + 'документ (✎)');
  }
  const monthStart = `${params.month}-01`;
  const others = (await exec.query<{ id: number; created: string; total_amount: string; supervisor_name: string; workers: number }>(
    `SELECT d.id, to_char(d.created_at AT TIME ZONE 'Europe/Moscow', 'DD.MM.YYYY') AS created,
            v.total_amount::text AS total_amount, v.supervisor_name,
            (SELECT count(*)::int FROM staff_deductions s WHERE s.distribution_id = d.id AND s.deleted_at IS NULL) AS workers
       FROM staff_deduction_distributions d
       JOIN staff_deduction_distribution_versions v ON v.distribution_id = d.id AND v.revision = d.revision
      WHERE d.month = $1::date AND d.deleted_at IS NULL AND d.id IS DISTINCT FROM $3::int
        AND v.brigade_ids && $2::uuid[]
        AND (v.object_id IS NULL OR $4::uuid IS NULL OR v.object_id = $4::uuid)
      ORDER BY d.created_at`,
    [monthStart, params.brigade_ids, params.distribution_id, params.object_id],
  )).rows;
  for (const other of others) {
    warnings.push(`Питание за ${monthTitle(params.month)} этим бригадам уже внесено: участок ${other.supervisor_name}, `
      + `${other.created} (${other.workers} сотр., ${formatRub(other.total_amount)})`);
  }
  if (participantIds.length > 0) {
    const withMeals = (await exec.query<{ count: number }>(
      `SELECT count(DISTINCT s.employee_id)::int AS count
         FROM staff_deductions s
        WHERE s.kind_id = $1 AND s.month = $2::date AND s.deleted_at IS NULL
          AND s.employee_id = ANY($3::int[]) AND s.distribution_id IS DISTINCT FROM $4::int`,
      [params.kind.id, monthStart, participantIds, params.distribution_id],
    )).rows[0]?.count ?? 0;
    if (withMeals > 0) {
      warnings.push(`У ${withMeals} рабочих уже есть «${params.kind.name}» за ${monthTitle(params.month)}`);
    }
  }
  if (touchedIds.length > 0) {
    const approved = (await exec.query<{ count: number }>(
      `SELECT count(DISTINCT employee_id)::int AS count FROM (
         SELECT employee_id FROM payroll_remainder_approvals WHERE month = $1::date AND employee_id = ANY($2::int[])
         UNION ALL
         SELECT employee_id FROM payroll_remainder_exports WHERE month = $1::date AND employee_id = ANY($2::int[])
       ) marked`,
      [monthStart, touchedIds],
    )).rows[0]?.count ?? 0;
    if (approved > 0) {
      warnings.push(`У ${approved} рабочих «К выплате» за ${monthTitle(params.month)} уже согласовано или отправлено `
        + 'в 1С — удержание изменит остаток, отметку придётся поставить заново');
    }
  }
  return warnings;
};

/** Строки документа сейчас (действующие) — «было» при правке. */
export const loadDistributionActiveRows = async (exec: DbExecutor, distributionId: number): Promise<IPreviousRow[]> => (
  await exec.query<IPreviousRow>(
    `SELECT s.employee_id, e.full_name, s.amount::text AS amount, s.worked_days
       FROM staff_deductions s
       JOIN employees e ON e.id = s.employee_id
      WHERE s.distribution_id = $1 AND s.deleted_at IS NULL
      ORDER BY e.full_name, s.employee_id`,
    [distributionId],
  )
).rows.map(row => ({ ...row, employee_id: Number(row.employee_id), worked_days: Number(row.worked_days) }));

/** Запрос делёжа для хешей из параметров превью. */
export const distributionRequest = (params: IPreviewParams, totalKopecks: bigint): IDistributionRequest => ({
  month: params.month,
  supervisor_employee_id: params.supervisor.employee_id,
  brigade_ids: params.brigade_ids,
  excluded_employee_ids: params.excluded_employee_ids,
  total_kopecks: totalKopecks,
  object_id: params.object_id,
});

/**
 * Доли по строкам (без убранных) и хеш: общая часть превью и /split (смена суммы или ✕ без пересчёта табеля). Суммы
 * нет — без долей и хеша.
 */
export const shareRows = (
  params: IPreviewParams,
  rows: ReadonlyArray<{ employee_id: number; days: number; brigade_days: Record<string, number> }>,
): { amounts: Map<number, string>; total_days: number; split_error: string | null; preview_hash: string | null; per_day: string | null } => {
  const excluded = new Set(params.excluded_employee_ids);
  const participants = rows.filter(row => !excluded.has(row.employee_id) && row.days > 0);
  const totalDays = participants.reduce((sum, row) => sum + row.days, 0);
  if (params.total_kopecks === null) {
    return { amounts: new Map(), total_days: totalDays, split_error: null, preview_hash: null, per_day: null };
  }
  const split = splitByDays(params.total_kopecks, participants);
  if (!split.ok) {
    return { amounts: new Map(), total_days: totalDays, split_error: SPLIT_REFUSAL_MESSAGES[split.reason], preview_hash: null, per_day: null };
  }
  const byId = new Map(participants.map(row => [row.employee_id, row]));
  const amounts = new Map(split.shares.map(share => [share.employee_id, kopecksToAmount(share.kopecks)]));
  const hash = previewHash(distributionRequest(params, params.total_kopecks), split.shares.map(share => ({
    employee_id: share.employee_id,
    days: share.days,
    brigade_days: byId.get(share.employee_id)?.brigade_days ?? {},
    kopecks: share.kopecks,
  })));
  const perDay = (params.total_kopecks * 2n + BigInt(split.totalDays)) / (BigInt(split.totalDays) * 2n);
  return { amounts, total_days: split.totalDays, split_error: null, preview_hash: hash, per_day: kopecksToAmount(perDay) };
};

/**
 * Объект расчёта: запрошенный (название — из списка объектов, иначе из skud_objects: у бригад могло не остаться дней на
 * нём), не запрошен — с наибольшим числом дней. Нет такого объекта или объектов нет — null.
 */
const resolveObject = async (
  exec: DbExecutor,
  site: ISiteDaysByObject,
  requested: string | null,
): Promise<{ id: string; name: string } | null> => {
  if (requested === null) {
    const top = site.objects[0];
    return top ? { id: top.object_id, name: top.name } : null;
  }
  const known = site.objects.find(object => object.object_id === requested);
  if (known) return { id: known.object_id, name: known.name };
  const row = (await exec.query<{ name: string }>('SELECT name FROM skud_objects WHERE id = $1::uuid', [requested])).rows[0];
  return row ? { id: requested, name: row.name } : null;
};

/** Превью по уже посчитанным дням участка (siteByObject — тем же exec): делится по дням на объекте params.object_id. */
export const buildDistributionPreview = async (
  exec: DbExecutor,
  siteByObject: ISiteDaysByObject,
  requestParams: IPreviewParams,
): Promise<IDistributionPreview> => {
  const object = await resolveObject(exec, siteByObject, requestParams.object_id);
  const params: IPreviewParams = { ...requestParams, object_id: object?.id ?? null };
  const site = siteOnObject(siteByObject, params.object_id);
  const excluded = new Set(params.excluded_employee_ids);
  const workerIds = site.workers.map(worker => worker.employee_id);
  const participantIds = workerIds.filter(id => !excluded.has(id));
  const previousRows = params.distribution_id === null ? [] : await loadDistributionActiveRows(exec, params.distribution_id);
  const previousById = new Map(previousRows.map(row => [row.employee_id, row]));
  const refusals = await distributionRefusals(exec, participantIds, params.month);
  const touchedIds = [...new Set([...participantIds, ...previousRows.map(row => row.employee_id)])];
  const warnings = await buildWarnings(exec, site, params, participantIds, touchedIds);
  const calculatedAt = (await exec.query<{ now: string }>(
    `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`,
  )).rows[0].now;

  const shares = shareRows(params, site.workers);
  const rows: IDistributionRow[] = site.workers.map(worker => {
    const previous = previousById.get(worker.employee_id);
    return {
      employee_id: worker.employee_id,
      full_name: worker.full_name,
      dismissal_date: worker.dismissal_date,
      days: worker.days,
      brigade_days: worker.brigade_days,
      transfers_check: worker.transfers_check,
      excluded: excluded.has(worker.employee_id),
      refusal: refusals.get(worker.employee_id) ?? null,
      amount: shares.amounts.get(worker.employee_id) ?? null,
      previous: previous ? { amount: previous.amount, days: previous.worked_days } : null,
    };
  });
  const present = new Set(workerIds);
  const removed = previousRows
    .filter(row => !present.has(row.employee_id))
    .map(row => ({ employee_id: row.employee_id, full_name: row.full_name, amount: row.amount, days: row.worked_days }));
  return {
    month: params.month,
    kind: params.kind,
    supervisor: params.supervisor,
    brigades: site.brigades.map(brigade => ({ id: brigade.id, name: brigade.name })),
    objects: siteByObject.objects,
    object_id: object?.id ?? null,
    object_name: object?.name ?? null,
    rows,
    removed,
    total_days: shares.total_days,
    total_amount: params.total_kopecks === null ? null : kopecksToAmount(params.total_kopecks),
    per_day: shares.per_day,
    split_error: shares.split_error,
    refused_count: rows.filter(row => !row.excluded && row.refusal !== null).length,
    preview_hash: shares.preview_hash,
    warnings,
    calculated_at: calculatedAt,
  };
};
