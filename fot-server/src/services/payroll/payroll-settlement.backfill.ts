/**
 * Перенос незакрытых записей блока «Пересчёт» (миграция 348) во взаиморасчёты (416), решение пользователя 10.12.2026.
 *
 * Для каждого месяца записи, который блок показывает (pickRecalcMonths: выплачен к дню правки, до ноября 2026):
 *   - редакция 1 вида backfill — «восстановленная база»: весь расчёт по ПРЕЖНИМ условиям на нынешнем табеле (это не
 *     доказательство исходной выплаты, так и подписано), source_ref — id записи;
 *   - движения accrual (+«было»), payout (−выплаты 1С месяца сейчас) и fix_difference на собственное расхождение месяца:
 *     позиция месяца 0, иначе вся «Сумма» стала бы долгом;
 *   - позиция закреплена (fixed_at), без остатка закрепления и месяца выплаты.
 * Разница «стало − было» не проводится: после переноса её находит проверка (runRecalcChecks) — строка «ожидает» в окне
 * «Перерасчёты», бухгалтер выбирает месяц выплаты. Запись 348 закрывается (settled_at) в той же транзакции, только
 * если перенесены все её месяцы; иначе сотрудник не трогается и в отчёте причина.
 *
 * Повтор безопасен: операция сотрудника — UUID из хеша (сотрудник + записи); уже перенесённый месяц пропускается.
 */
import { createHash } from 'node:crypto';

import { query, withTransaction } from '../../config/postgres.js';
import { getPayoutForEmployees } from './payroll-calc.service.js';
import { lockPayrollEmployeesInOrder } from './payroll-document-batch.service.js';
import { listPayrollRemainder } from './payroll-remainder-1c.service.js';
import { organizationByInn } from './payroll-settlement.fix.js';
import { runRecalcChecks } from './payroll-settlement.recalc.js';
import { amountOf, cents, SETTLEMENT_START_MONTH, sha256Json, type SettlementOrganization } from './payroll-settlement.rules.js';
import { insertMovement, insertOperation, insertVersion, saveOperationResult } from './payroll-settlement.store.js';
import { pickRecalcMonths, termsForMonth, type IRecalcRecord } from './payroll-terms-recalc.rules.js';
import { loadFinalPayoutDates } from './payroll-terms-recalc.service.js';

export const BACKFILL_LABEL = 'восстановленная база';

export type BackfillLineStatus = 'ready' | 'exists' | 'new_period' | 'failed';

export interface IBackfillLine {
  record_id: number;
  month: string;
  status: BackfillLineStatus;
  reason: string | null;
  organization: SettlementOrganization | null;
  /** «Было» — по прежним условиям; «стало» — сейчас; разница — что появится в «Ожидают». */
  was: string | null;
  became: string | null;
  difference: string | null;
  /** Выплачено 1С за месяц (ведомости + «ФСС в ЗП» + удержания 1С). */
  paid: string | null;
  /** Только для записи: расчёт «было» и выплаты. */
  payload?: { calc: unknown; paid: string; fss: string; deductions_1c: string; documents: unknown[] };
}

export interface IBackfillEmployee {
  employee_id: number;
  full_name: string | null;
  record_ids: number[];
  lines: IBackfillLine[];
  /** Можно переносить: ни один месяц не упал. */
  ok: boolean;
}

export interface IBackfillApplied {
  employee_id: number;
  status: 'applied' | 'replayed' | 'skipped';
  reason: string | null;
  months: string[];
}

interface IRecordRow extends IRecalcRecord {
  employee_id: number;
}

const loadOpenRecords = (employeeIds: readonly number[] | null): Promise<IRecordRow[]> => query<IRecordRow>(
  `SELECT id, employee_id,
          to_char(effective_from, 'YYYY-MM-DD') AS effective_from,
          to_char(created_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS changed_on,
          previous_terms,
          ARRAY(SELECT to_char(m, 'YYYY-MM') FROM unnest(paid_months_1c) AS m) AS paid_months_1c
     FROM payroll_terms_recalcs
    WHERE settled_at IS NULL AND ($1::int[] IS NULL OR employee_id = ANY($1::int[]))
    ORDER BY employee_id, id`,
  [employeeIds === null ? null : [...employeeIds]],
);

/** UUID операции переноса сотрудника: тот же набор записей — та же операция. */
export const backfillOperationId = (employeeId: number, recordIds: readonly number[]): string => {
  const hex = createHash('sha256').update(`payroll-backfill-348:${employeeId}:${[...recordIds].sort((a, b) => a - b).join(',')}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const failed = (record: IRecalcRecord, month: string, reason: string): IBackfillLine => ({
  record_id: record.id, month, status: 'failed', reason, organization: null, was: null, became: null, difference: null, paid: null,
});

/** Месяц записи: «было» по прежним условиям, «стало», выплаты и организация. */
const planMonth = async (employeeId: number, record: IRecalcRecord, month: string): Promise<IBackfillLine> => {
  if (month >= SETTLEMENT_START_MONTH) {
    return {
      record_id: record.id, month, status: 'new_period', reason: 'с ноября 2026 — закрепление месяца, «Остаток» считается вживую',
      organization: null, was: null, became: null, difference: null, paid: null,
    };
  }
  const existing = await query<{ revision: number }>(
    'SELECT revision FROM payroll_calc_versions WHERE employee_id = $1 AND month = $2::date ORDER BY revision LIMIT 1',
    [employeeId, `${month}-01`],
  );
  if (existing.length > 0) {
    return {
      record_id: record.id, month, status: 'exists', reason: 'месяц уже в учёте', organization: null,
      was: null, became: null, difference: null, paid: null,
    };
  }
  const previousTerms = termsForMonth(record.previous_terms, month);
  const calc = (await getPayoutForEmployees([employeeId], month, null, undefined, {
    fixBrigades: false, strictSources: true, withHoursByDay: true,
    previousTerms: new Map([[employeeId, previousTerms]]), withPreviousCalc: true,
  })).get(employeeId);
  if (!calc || calc.state !== 'closed' || !calc.previous_calc) return failed(record, month, 'месяц не посчитан (табель или бригада не закрыты)');
  const page = await listPayrollRemainder(
    { month, organizationInn: null, employeeIds: [employeeId], afterId: null, limit: 1 },
    { requireApproval: false, withCalcs: true },
  );
  const row = page.rows.find(item => item.employee_id === employeeId);
  const diagnostics = page.diagnostics.get(employeeId);
  if (!row || !diagnostics) return failed(record, month, 'сотрудника нет в остатке месяца (подрядчик или не выгружается в 1С)');
  const organization = organizationByInn(row.organization?.inn);
  if (organization === null) return failed(record, month, 'организация месяца не определена');
  const { previous_net: _previousNet, previous_calc: previousCalc, terms: _terms, ...live } = calc;
  // «Было» — тот же расчёт месяца, строки и суммы по прежним условиям; условия — прежние.
  const wasCalc = { ...live, ...previousCalc, terms: previousTerms };
  const paid = cents(diagnostics.paid) + cents(diagnostics.fss) + cents(diagnostics.deductions_1c);
  return {
    record_id: record.id,
    month,
    status: 'ready',
    reason: null,
    organization,
    was: previousCalc.net,
    became: calc.net,
    difference: amountOf(cents(calc.net) - cents(previousCalc.net)),
    paid: amountOf(paid),
    payload: {
      calc: wasCalc,
      paid: diagnostics.paid,
      fss: diagnostics.fss,
      deductions_1c: diagnostics.deductions_1c,
      documents: diagnostics.documents ?? [],
    },
  };
};

/** Что перенесётся: по сотрудникам, месяцы блока «Пересчёт». Только чтение. */
export const planBackfill = async (employeeIds: readonly number[] | null): Promise<IBackfillEmployee[]> => {
  const records = await loadOpenRecords(employeeIds);
  const byEmployee = new Map<number, IRecordRow[]>();
  for (const record of records) byEmployee.set(record.employee_id, [...(byEmployee.get(record.employee_id) ?? []), record]);
  const names = new Map((await query<{ id: number; full_name: string | null }>(
    'SELECT id, full_name FROM employees WHERE id = ANY($1::int[])', [[...byEmployee.keys()]],
  )).map(row => [Number(row.id), row.full_name] as const));
  const result: IBackfillEmployee[] = [];
  for (const [employeeId, employeeRecords] of byEmployee) {
    const picked = pickRecalcMonths(employeeRecords, await loadFinalPayoutDates(employeeId));
    const lines: IBackfillLine[] = [];
    for (const { month, record } of [...picked].reverse()) {
      try {
        lines.push(await planMonth(employeeId, record, month));
      } catch (err) {
        lines.push(failed(record, month, `ошибка расчёта: ${err instanceof Error ? err.name : 'unknown'}`));
      }
    }
    result.push({
      employee_id: employeeId,
      full_name: names.get(employeeId) ?? null,
      record_ids: employeeRecords.map(record => record.id),
      lines,
      ok: lines.every(line => line.status !== 'failed'),
    });
  }
  return result;
};

/**
 * Перенести сотрудника: одна транзакция — редакции, движения, позиции и закрытие записей 348. Месяц, ставший занятым
 * между планом и записью, — откат всего сотрудника. После коммита — проверка его месяцев (строки «ожидает»).
 */
export const applyBackfillEmployee = async (plan: IBackfillEmployee): Promise<IBackfillApplied> => {
  if (!plan.ok) {
    const reasons = plan.lines.filter(line => line.status === 'failed').map(line => `${line.month}: ${line.reason}`);
    return { employee_id: plan.employee_id, status: 'skipped', reason: reasons.join('; '), months: [] };
  }
  const ready = plan.lines.filter(line => line.status === 'ready');
  const operationId = backfillOperationId(plan.employee_id, plan.record_ids);
  const requestHash = sha256Json({ employee: plan.employee_id, records: plan.record_ids, months: ready.map(line => line.month) });
  const outcome = await withTransaction(async (client): Promise<IBackfillApplied> => {
    if (!(await insertOperation(client, { operationId, kind: 'backfill', requestHash, createdBy: null }))) {
      return { employee_id: plan.employee_id, status: 'replayed', reason: 'уже перенесено', months: [] };
    }
    await lockPayrollEmployeesInOrder(client, [plan.employee_id]);
    const author = { id: null, name: null };
    for (const line of ready) {
      const busy = await client.query(
        'SELECT 1 FROM payroll_calc_versions WHERE employee_id = $1 AND month = $2::date LIMIT 1',
        [plan.employee_id, `${line.month}-01`],
      );
      if ((busy.rowCount ?? 0) > 0) throw new Error(`backfill_conflict:${line.month}`);
      const organization = line.organization as SettlementOrganization;
      const net = cents(line.was);
      const paid = cents(line.paid);
      const key = (suffix: string): string => `${plan.employee_id}:${line.month}:${suffix}`;
      const versionId = await insertVersion(client, operationId, author, {
        employeeId: plan.employee_id, month: line.month, revision: 1, kind: 'backfill', organization, net,
        resultHash: sha256Json(line.payload?.calc), payload: line.payload ?? { calc: null },
        reasons: [], label: BACKFILL_LABEL, sourceRef: line.record_id, itemKey: key('version'),
      });
      await insertMovement(client, operationId, author, {
        employeeId: plan.employee_id, organization, refMonth: line.month, registeredMonth: line.month, kind: 'accrual',
        amount: net, versionId, details: { backfill: true, source_ref: line.record_id }, itemKey: key('accrual'),
      });
      await insertMovement(client, operationId, author, {
        employeeId: plan.employee_id, organization, refMonth: line.month, registeredMonth: line.month, kind: 'payout',
        amount: -paid, details: { backfill: true, documents: line.payload?.documents ?? [] }, itemKey: key('payout'),
      });
      // Своё расхождение месяца («было» ≠ выплаченному) — не долг: позиция 0, разницу «стало − было» найдёт проверка.
      await insertMovement(client, operationId, author, {
        employeeId: plan.employee_id, organization, refMonth: line.month, registeredMonth: line.month, kind: 'fix_difference',
        amount: paid - net, details: { decision: 'backfill_base' }, itemKey: key('fix_difference'),
      });
      await client.query(
        `INSERT INTO payroll_settlement_positions
           (employee_id, ref_month, organization, payable_month, carry, carry_reason, fixed_remainder, fixed_at, fixed_by, updated_by)
         VALUES ($1, $2::date, $3, NULL, 0, NULL, NULL, now(), NULL, NULL)`,
        [plan.employee_id, `${line.month}-01`, organization],
      );
    }
    await client.query(
      'UPDATE payroll_terms_recalcs SET settled_at = now() WHERE id = ANY($1::int[]) AND settled_at IS NULL',
      [plan.record_ids],
    );
    const result: IBackfillApplied = {
      employee_id: plan.employee_id, status: 'applied', reason: null, months: ready.map(line => line.month),
    };
    await saveOperationResult(client, operationId, result);
    return result;
  });
  if (outcome.status === 'applied' && outcome.months.length > 0) {
    await runRecalcChecks({ employeeIds: [plan.employee_id], months: outcome.months });
  }
  return outcome;
};
