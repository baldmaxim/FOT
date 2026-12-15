import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

// Взаиморасчёты (миграция 416) на настоящем PostgreSQL: закрепление ноября (предпросмотр → запись, повтор операции,
// другой состав — 409), перенос минуса до 0 (Левицкий: −17 441 → декабрь; Исаев с «Премиями» — галка не встаёт),
// ворота этапа 1 для 1С и «К выплате», перерасчёт (проверка → «Провести» → отмена → снова «ожидает», «Не учитывать»),
// изменение выплат закреплённого месяца, закрепление декабря с зачётом переноса, неизменяемость регистра.
// Расчёт ФОТ замокан (его правила — свои тесты), остаток месяца — настоящий listPayrollRemainder. Запускается только при
// FOT_TEST_PG_URL — ПУСТАЯ тестовая БД.

const PG_URL = process.env.FOT_TEST_PG_URL;
vi.hoisted(() => {
  if (process.env.FOT_TEST_PG_URL) process.env.DATABASE_URL = process.env.FOT_TEST_PG_URL;
});

const ARCHIVE = 'f0000000-0000-4000-8000-000000000000';
const calcState = vi.hoisted(() => ({ byKey: new Map<string, unknown>(), previous: new Map<string, { net: string }>() }));

vi.mock('./payroll-calc.service.js', () => ({
  // withPreviousCalc (перенос 348): к расчёту — «было» по прежним условиям, если тест его задал.
  getPayoutForEmployees: vi.fn(async (ids: number[], month: string, _req: unknown, _metrics: unknown,
    options?: { withPreviousCalc?: boolean }) => new Map(
    ids.filter(id => calcState.byKey.has(`${id}|${month}`)).map(id => {
      const calc = calcState.byKey.get(`${id}|${month}`) as Record<string, unknown>;
      const previous = options?.withPreviousCalc ? calcState.previous.get(`${id}|${month}`) : undefined;
      return [id, previous ? { ...calc, previous_net: previous.net, previous_calc: previous } : calc];
    }),
  )),
  getPreliminaryPayoutForEmployees: vi.fn(),
}));
vi.mock('./payroll-terms.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./payroll-terms.service.js')>()),
  getTermsForPeriod: vi.fn(async () => new Map()),
}));
vi.mock('./payroll-registry-scope.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./payroll-registry-scope.service.js')>()),
  resolvePayrollArchiveDepartmentId: vi.fn(async () => 'f0000000-0000-4000-8000-000000000000'),
}));
vi.mock('./payroll-1c-payouts.matching.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./payroll-1c-payouts.matching.js')>()),
  loadPayoutEligibility: vi.fn(async (ids: number[]) => new Map(ids.map(id => [id, {
    id, full_name: `Сотрудник ${id}`, employment_status: 'active', hire_date: null, dismissal_date: null, org_department_id: null,
    eligible: true, department: null, departmentNames: [], workedInMonth: true,
  }]))),
}));
vi.mock('../timesheet-export-mode.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../timesheet-export-mode.service.js')>()),
  resolveExportModes: vi.fn(async () => new Map()),
}));

import { closeDb } from '../../config/postgres.js';
import type { IPayrollCalcClosed } from './payroll-calc.service.js';
import { listPayrollRemainder } from './payroll-remainder-1c.service.js';
import { approveRemainders } from './payroll-remainder-approvals.service.js';
import { ackRemainders } from './payroll-remainder-ack.service.js';
import { reverseOperation, setCarry } from './payroll-settlement.adjust.js';
import { applyBackfillEmployee, planBackfill } from './payroll-settlement.backfill.js';
import { applyFixation, previewFixation } from './payroll-settlement.fix.js';
import { getSettlementColumns, getSettlementHistory } from './payroll-settlement.read.js';
import { decideRecalcs, runRecalcChecks } from './payroll-settlement.recalc.js';
import { sha256Json } from './payroll-settlement.rules.js';
import { loadChecks } from './payroll-settlement.store.js';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../../docs/migrations/${name}`, import.meta.url)), 'utf8');
let raw: Pool | null = null;
const sql = async (text: string, params: unknown[] = []) => (await raw!.query(text, params)).rows;

const ROOT = '00000000-0000-4000-8000-000000000000';
const SU10 = '2cd8a403-6454-408b-9c2b-8a2db65c7511';
const D1 = 'a1000000-0000-4000-8000-000000000000';
const INN_SU10 = '7736255508';
const USER = 'b0000000-0000-4000-8000-000000000000';
const NOV = '2026-11';
const DEC = '2026-12';

const closedCalc = (net: string, month: string): IPayrollCalcClosed => ({
  state: 'closed', quality: 'materialized', basis_ids: [1], version_ids: [1], norm_days: 22,
  period_from: `${month}-01`, period_to: `${month}-28`, worked_days: { workday: 22, dayoff: 0 },
  absences: { vacation: 0, sick: 0, educational_leave: 0 } as IPayrollCalcClosed['absences'],
  rate_allowances: [], terms: [], lines: [{ code: 'contract', amount: net }], deductions: [], accrued: net, deducted: '0.00', net,
  missing: [],
});
const setCalc = (employeeId: number, month: string, net: string): void => {
  calcState.byKey.set(`${employeeId}|${month}`, closedCalc(net, month));
};

let docNo = 0;
/** Ведомость 1С (файл) одной строкой: сотрудник, месяц начисления, способ выплаты; guid — как в подтверждении 1С. */
const payout = async (employeeId: number, month: string, method: string, amount: string, guid: string = randomUUID()): Promise<void> => {
  docNo += 1;
  const [doc] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                             organization_inn, total_amount, content_hash, revision, origin)
                           VALUES ($1, $2, $3::date, $4::date, $5, $6, $7, $8, 1, 'file') RETURNING id`,
  [guid, `0000-${String(docNo).padStart(6, '0')}`, `${month}-20`, `${month}-01`, method, INN_SU10, amount, 'e'.repeat(64)]);
  await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution,
               resolution_reason) VALUES ($1, 1, $2, $3, $4, $5, 'confirmed', 'файл')`,
  [doc.id, `k${docNo}`, `Сотрудник ${employeeId}`, amount, employeeId]);
};

const count = async (table: string): Promise<number> => (await sql(`SELECT count(*)::int AS n FROM ${table}`))[0].n;

describe.skipIf(!PG_URL)('payroll-settlement — PostgreSQL', () => {
  beforeAll(async () => {
    const { Pool: PgPool } = await import('pg');
    raw = new PgPool({ connectionString: PG_URL, max: 3 });
    await sql(`DROP TABLE IF EXISTS payroll_remainder_blocks, payroll_terms_recalcs, payroll_recalc_checks, payroll_settlement_positions, payroll_settlement_movements,
                 payroll_calc_versions, payroll_settlement_operations, payroll_settlement_access, audit_logs,
                 payroll_one_time_supplements,
                 payroll_1c_deduction_journal, payroll_1c_deduction_lines, payroll_1c_deduction_snapshots,
                 payroll_deduction_kinds, staff_deductions, payroll_planned_deductions,
                 payroll_fss_journal, payroll_fss_payments, payroll_fss_registries,
                 payroll_remainder_exports, payroll_remainder_approvals, payroll_1c_payout_to_pay_superseded, payroll_1c_payout_api_states, payroll_1c_payout_api_batches,
                 payroll_1c_payout_imports, payroll_1c_payout_lines, payroll_1c_payout_documents, employee_hr_profiles,
                 employee_assignments, employee_dismissal_events, payroll_paid_amounts, skud_daily_summary,
                 attendance_adjustments, employees, org_departments, user_profiles, data_api_keys, skud_objects, schema_migrations CASCADE`);
    await sql(`CREATE TABLE org_departments (id uuid PRIMARY KEY, parent_id uuid, name text NOT NULL, kind text,
                 is_active boolean NOT NULL DEFAULT true)`);
    await sql(`CREATE OR REPLACE FUNCTION public.get_descendant_department_ids(p_root_ids uuid[]) RETURNS TABLE(id uuid)
                 LANGUAGE sql STABLE AS $$
                 WITH RECURSIVE tree AS (
                   SELECT d.id, d.parent_id FROM org_departments d WHERE d.id = ANY(p_root_ids)
                   UNION ALL SELECT d.id, d.parent_id FROM org_departments d JOIN tree t ON d.parent_id = t.id)
                 SELECT t.id FROM tree t $$`);
    await sql(`CREATE TABLE employees (id int PRIMARY KEY, full_name text, last_name text, first_name text,
                 employment_status text NOT NULL DEFAULT 'active', is_archived boolean NOT NULL DEFAULT false,
                 org_department_id uuid, hire_date date, dismissal_date date, excluded_from_1c boolean NOT NULL DEFAULT false)`);
    await sql('CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text)');
    await sql('CREATE TABLE data_api_keys (id uuid PRIMARY KEY)');
    await sql('CREATE TABLE employee_hr_profiles (employee_id int PRIMARY KEY, passdesk_id_all uuid)');
    await sql('CREATE TABLE employee_assignments (employee_id int, org_department_id uuid, effective_from date NOT NULL, effective_to date)');
    await sql(`CREATE TABLE employee_dismissal_events (id serial PRIMARY KEY, employee_id int, from_department_id uuid,
                 dismissal_date date, cancelled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`);
    await sql('CREATE TABLE payroll_paid_amounts (employee_id int, month date, item_code text, amount numeric(12,2))');
    await sql('CREATE TABLE skud_daily_summary (employee_id int, date date, total_minutes int)');
    await sql('CREATE TABLE attendance_adjustments (employee_id int, work_date date)');
    await sql('CREATE TABLE skud_objects (id uuid PRIMARY KEY, name text NOT NULL, alt_name text)');
    // Разовые доплаты (315) — пустые: только для состава штата месяца.
    await sql('CREATE TABLE payroll_one_time_supplements (employee_id int NOT NULL, month date NOT NULL, deleted_at timestamptz)');
    await sql(`CREATE TABLE audit_logs (id serial PRIMARY KEY, user_id uuid, action varchar NOT NULL, entity_type varchar,
                 entity_id varchar, details jsonb, ip_address inet, user_agent text, created_at timestamptz DEFAULT now())`);
    for (const name of ['328_payroll_1c_payouts.sql', '366_payroll_1c_payouts_sm_inn.sql', '367_payroll_payouts_brigade_sheet.sql',
      '379_payroll_1c_payouts_api.sql', '388_payroll_1c_payouts_manual_edit.sql', '389_payroll_1c_payout_lines_added.sql',
      '391_payroll_remainder_approvals.sql', '394_payroll_remainder_exports.sql', '395_payroll_1c_payout_api_receipts.sql',
      '356_payroll_fss_payments.sql', '411_payroll_fss_registries.sql']) {
      await sql(read(name));
    }
    await sql(`CREATE TABLE payroll_deduction_kinds (id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, name text NOT NULL)`);
    await sql(`CREATE TABLE staff_deductions (id serial PRIMARY KEY, employee_id int, month date, kind_id int, amount numeric(12,2),
                 violation_date date, deleted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`);
    await sql(`CREATE TABLE payroll_planned_deductions (id serial PRIMARY KEY, employee_id int, kind_id int, amount numeric(12,2),
                 last_month_amount numeric(12,2), month_from date, month_to date, deleted_at timestamptz,
                 created_at timestamptz NOT NULL DEFAULT now())`);
    await sql(read('413_payroll_1c_deductions.sql'));
    await sql(read('416_payroll_settlements.sql'));
    // Повторный запуск миграции безопасен.
    await sql(read('416_payroll_settlements.sql'));
    // «Блокировка премии» (420): пусто — отметки «К выплате» и ответ 1С как без неё.
    await sql(read('420_payroll_remainder_blocks.sql'));

    await sql(`INSERT INTO user_profiles (id, full_name) VALUES ($1, 'Бухгалтер Расчётов')`, [USER]);
    await sql(`INSERT INTO org_departments (id, parent_id, name, kind) VALUES
      ($1, NULL, 'Объект', 'object'), ($2, $1, '(СУ-10) ООО СУ-10', NULL), ($3, $2, 'Отдел СУ-10', NULL), ($4, $1, 'Уволенные', NULL),
      ($5, $1, 'Подрядные организации', NULL)`,
    [ROOT, SU10, D1, ARCHIVE, 'c0000000-0000-4000-8000-000000000000']);
    await sql(`INSERT INTO employees (id, full_name, last_name, first_name, employment_status, org_department_id, hire_date) VALUES
      (1, 'Левицкий Сергей Сергеевич', 'Левицкий', 'Сергей', 'active', $1, '2025-01-01'),
      (2, 'Исаев Данияр Маратович', 'Исаев', 'Данияр', 'active', $1, '2025-01-01'),
      (3, 'Кузнецов Кузьма', 'Кузнецов', 'Кузьма', 'active', $1, '2025-01-01')`, [D1]);
    await sql(`INSERT INTO employee_assignments VALUES (1, $1, '2025-01-01', NULL), (2, $1, '2025-01-01', NULL),
                 (3, $1, '2025-01-01', NULL)`, [D1]);

    // Ноябрь. Левицкий: по часам 195 059, 1С — аванс + ЗП по дням 212 500 → −17 441. Исаев: 160 000, «Премии» + аванс → −94 455.
    setCalc(1, NOV, '195059.00');
    setCalc(2, NOV, '160000.00');
    await payout(1, NOV, 'Аванс', '95625.00');
    await payout(1, NOV, 'Зарплата за месяц', '116875.00');
    await payout(2, NOV, 'Премии', '229399.00');
    await payout(2, NOV, 'Аванс', '25056.00');
    // Декабрь: Левицкий 212 500, аванс 95 625 → свой 116 875.
    setCalc(1, DEC, '212500.00');
    await payout(1, DEC, 'Аванс', '95625.00');
  });

  afterAll(async () => {
    await raw?.query('DROP TABLE IF EXISTS staff_deductions, payroll_planned_deductions').catch(() => undefined);
    await closeDb();
    await raw?.end();
  });

  const FIX_OP = randomUUID();
  let novRows: Awaited<ReturnType<typeof previewFixation>>['rows'] = [];

  it('предпросмотр ноября: остаток своего месяца, галка переноса минуса по чистоте выплат', async () => {
    const preview = await previewFixation({ month: NOV, organizationInn: null, employeeIds: [1, 2], afterId: null, limit: 200 });
    novRows = preview.rows;
    expect(preview.rows.map(row => row.employee_id)).toEqual([1, 2]);
    expect(preview.rows[0]).toMatchObject({
      status: 'ready', organization: 'su10', net: '195059.00', paid: '212500.00', own: '-17441.00', remainder: '-17441.00',
      carry_default: true, carry_reason: null,
    });
    expect(preview.rows[1]).toMatchObject({
      status: 'ready', own: '-94455.00', carry_default: false, carry_reason: 'в месяце были выплаты: Премии 229 399,00',
    });
    expect(preview.rows[0].fix_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('закрепление ноября: редакция, движения, перенос; повтор — тот же ответ без новых строк; другой состав — 409', async () => {
    const items = [
      { employee_id: 1, fix_hash: novRows[0].fix_hash!, carry: true },
      { employee_id: 2, fix_hash: novRows[1].fix_hash!, carry: false },
    ];
    const result = await applyFixation({ month: NOV, operationId: FIX_OP, items, userId: USER });
    expect(result).toEqual({
      fixed: [
        { employee_id: 1, net: '195059.00', position: '-17441.00', payable_month: DEC },
        { employee_id: 2, net: '160000.00', position: '-94455.00', payable_month: null },
      ],
      refused: [],
    });
    expect(await sql(`SELECT employee_id, to_char(payable_month, 'YYYY-MM') AS payable, carry::text, carry_reason,
                             fixed_remainder::text FROM payroll_settlement_positions ORDER BY employee_id`)).toEqual([
      { employee_id: 1, payable: DEC, carry: '17441.00', carry_reason: null, fixed_remainder: '-17441.00' },
      { employee_id: 2, payable: null, carry: '0.00', carry_reason: 'в месяце были выплаты: Премии 229 399,00', fixed_remainder: '-94455.00' },
    ]);
    const movements = await count('payroll_settlement_movements');
    expect(movements).toBe(4);
    expect(await applyFixation({ month: NOV, operationId: FIX_OP, items, userId: USER })).toEqual(result);
    expect(await count('payroll_settlement_movements')).toBe(movements);
    await expect(applyFixation({ month: NOV, operationId: FIX_OP, items: items.slice(0, 1), userId: USER }))
      .rejects.toMatchObject({ status: 409, code: 'operation_conflict' });
    // Новая операция по закреплённому — отказ «уже закреплён», не второе закрепление.
    const again = await applyFixation({ month: NOV, operationId: randomUUID(), items: items.slice(0, 1), userId: USER });
    expect(again).toMatchObject({ fixed: [], refused: [{ employee_id: 1, code: 'already_fixed' }] });
    expect(await sql(`SELECT action FROM audit_logs ORDER BY id`)).toEqual([{ action: 'PAYROLL_MONTH_FIXED' }]);
  });

  it('регистр неизменяем: UPDATE суммы и DELETE — ошибка, обнуление автора (FK SET NULL) — можно', async () => {
    await expect(sql('UPDATE payroll_settlement_movements SET amount = 1 WHERE employee_id = 1')).rejects.toThrow();
    await expect(sql('DELETE FROM payroll_settlement_movements WHERE employee_id = 1')).rejects.toThrow();
    await expect(sql('DELETE FROM payroll_calc_versions WHERE employee_id = 1')).rejects.toThrow();
    await sql(`INSERT INTO user_profiles (id, full_name) VALUES ('b1000000-0000-4000-8000-000000000000', 'Временный')`);
    await sql(`INSERT INTO payroll_settlement_access (user_id) VALUES ('b1000000-0000-4000-8000-000000000000')`);
    await sql(`DELETE FROM user_profiles WHERE id = 'b1000000-0000-4000-8000-000000000000'`);
    expect(await count('payroll_settlement_access')).toBe(0);
  });

  it('декабрь: перенесённый минус уменьшает остаток до 0; 1С и «К выплате» такую строку не получают (этап 1)', async () => {
    const columns = await getSettlementColumns([1, 2], [DEC]);
    expect(columns.get(1)!.month).toMatchObject({
      opening: { debt: '0.00', overpay: '-17441.00' }, debts: [], carry_in: [{ ref_month: NOV, amount: '17441.00' }], own_adjust: '0.00', fixed: null,
    });
    // Исаев: переплата в сальдо, не переносится.
    expect(columns.get(2)!.month).toMatchObject({ opening: { overpay: '-94455.00' }, carry_in: [] });

    const gated = await listPayrollRemainder({ month: DEC, organizationInn: null, employeeIds: [1], afterId: null, limit: 10 }, { requireApproval: true });
    expect(gated.rows[0]).toMatchObject({ ready: false, reasons: ['carry_pending'], remainder: null });
    const novApi = await listPayrollRemainder({ month: NOV, organizationInn: null, employeeIds: [1], afterId: null, limit: 10 }, { requireApproval: true });
    expect(novApi.rows[0].reasons).toEqual(['period_fixed']);
    const approval = await approveRemainders(DEC, [{ employee_id: 1, remainder: '116875.00' }], USER);
    expect(approval.accepted).toEqual([]);

    // Предпросмотр декабря: свой 116 875 − перенос 17 441 = 99 434.
    const preview = await previewFixation({ month: DEC, organizationInn: null, employeeIds: [1], afterId: null, limit: 10 });
    expect(preview.rows[0]).toMatchObject({ own: '116875.00', carry_in: '17441.00', absorbed: '17441.00', remainder: '99434.00' });
  });

  it('галка переноса: снять и вернуть, пока декабрь не закреплён', async () => {
    expect(await setCarry({ employeeId: 1, refMonth: NOV, carry: false, operationId: randomUUID(), userId: USER }))
      .toEqual({ ref_month: NOV, carry: '0.00', payable_month: null });
    expect((await getSettlementColumns([1], [DEC])).get(1)!.month!.carry_in).toEqual([]);
    expect(await setCarry({ employeeId: 1, refMonth: NOV, carry: true, operationId: randomUUID(), userId: USER }))
      .toEqual({ ref_month: NOV, carry: '17441.00', payable_month: DEC });
    await expect(setCarry({ employeeId: 2, refMonth: '2026-10', carry: true, operationId: randomUUID(), userId: USER }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('перерасчёт ноября: проверка → «Провести» → повторная проверка пуста → «Отменить» → снова ожидает', async () => {
    // Правка задним числом: ноябрь Левицкого стал 200 000 (+4 941).
    setCalc(1, NOV, '200000.00');
    expect(await runRecalcChecks({ employeeIds: [1, 2], months: [NOV] })).toMatchObject({ checked: 2, pending: 1 });
    const [check] = await loadChecks([1], { state: 'pending' });
    expect(check).toMatchObject({ kind: 'recalc', base_revision: 1, base_amount: '195059.00', live_amount: '200000.00', delta: '4941.00' });
    // Повтор проверки — та же строка.
    await runRecalcChecks({ employeeIds: [1], months: [NOV] });
    expect(await loadChecks([1], { state: 'pending' })).toHaveLength(1);

    // Отпечаток устарел — отказ без записи.
    const stale = await decideRecalcs({
      decision: 'post', operationId: randomUUID(), userId: USER, today: DEC,
      items: [{ employee_id: 1, month: NOV, kind: 'recalc', live_hash: '0'.repeat(64), delta: '4941.00' }],
    });
    expect(stale).toMatchObject({ done: [], refused: [{ code: 'changed' }] });

    const POST_OP = randomUUID();
    const item = { employee_id: 1, month: NOV, kind: 'recalc' as const, live_hash: check.live_hash, delta: '4941.00' };
    const posted = await decideRecalcs({ decision: 'post', operationId: POST_OP, userId: USER, today: DEC, items: [item] });
    expect(posted).toEqual({ done: [{ employee_id: 1, month: NOV, kind: 'recalc', registered_month: DEC }], refused: [] });
    expect(await decideRecalcs({ decision: 'post', operationId: POST_OP, userId: USER, today: DEC, items: [item] })).toEqual(posted);
    expect(await sql(`SELECT revision, kind, net::text FROM payroll_calc_versions WHERE employee_id = 1 ORDER BY revision`))
      .toEqual([{ revision: 1, kind: 'fixed', net: '195059.00' }, { revision: 2, kind: 'recalc', net: '200000.00' }]);

    // «Перерасчёт» декабря +4 941; позиция ноября −12 500 — переносится уже 12 500, а не 17 441.
    const columns = (await getSettlementColumns([1], [DEC])).get(1)!;
    expect(columns).toMatchObject({ recalc: '4941.00', pending: null, pending_count: 0 });
    expect(columns.month!.carry_in).toEqual([{ ref_month: NOV, amount: '12500.00' }]);
    expect(await runRecalcChecks({ employeeIds: [1], months: [NOV] })).toMatchObject({ pending: 0 });

    // «Отменить»: сторно + редакция как первая; различие снова ожидает; вторая отмена — 409.
    expect(await reverseOperation({ employeeId: 1, originalOperationId: POST_OP, operationId: randomUUID(), userId: USER }))
      .toEqual({ reversed: 1, employee_id: 1 });
    await expect(reverseOperation({ employeeId: 1, originalOperationId: POST_OP, operationId: randomUUID(), userId: USER }))
      .rejects.toMatchObject({ code: 'already_reversed' });
    expect((await getSettlementColumns([1], [DEC])).get(1)!.recalc).toBeNull();
    expect(await runRecalcChecks({ employeeIds: [1], months: [NOV] })).toMatchObject({ pending: 1 });
    const [again] = await loadChecks([1], { state: 'pending' });
    expect(again).toMatchObject({ base_revision: 3, delta: '4941.00' });

    // «Не учитывать»: остаётся скрытым при той же правке, всплывает при новой.
    await decideRecalcs({
      decision: 'dismiss', operationId: randomUUID(), userId: USER, today: DEC,
      items: [{ employee_id: 1, month: NOV, kind: 'recalc', live_hash: again.live_hash, delta: '4941.00', reason: 'учтено премией' }],
    });
    await runRecalcChecks({ employeeIds: [1], months: [NOV] });
    expect(await loadChecks([1], { state: 'dismissed' })).toMatchObject([{ dismissed_reason: 'учтено премией' }]);
    setCalc(1, NOV, '201000.00');
    await runRecalcChecks({ employeeIds: [1], months: [NOV] });
    expect(await loadChecks([1], { state: 'pending' })).toMatchObject([{ delta: '5941.00' }]);
    setCalc(1, NOV, '195059.00');
    await runRecalcChecks({ employeeIds: [1], months: [NOV] });
    expect(await loadChecks([1], { state: null })).toEqual([]);
  });

  it('выплаты закреплённого месяца изменились: payout_change ожидает, «Уже учтено в 1С» — сальдо без изменений', async () => {
    await payout(2, NOV, 'Премии', '1000.00');
    await runRecalcChecks({ employeeIds: [2], months: [NOV] });
    const [check] = await loadChecks([2], { state: 'pending' });
    expect(check).toMatchObject({ kind: 'payout_change', base_amount: '254455.00', live_amount: '255455.00', delta: '1000.00' });
    const before = (await getSettlementHistory(2, DEC)).months.find(month => month.month === DEC)!.closing;
    await decideRecalcs({
      decision: 'ack', operationId: randomUUID(), userId: USER, today: DEC,
      items: [{ employee_id: 2, month: NOV, kind: 'payout_change', live_hash: check.live_hash, delta: '1000.00' }],
    });
    expect((await getSettlementHistory(2, DEC)).months.find(month => month.month === DEC)!.closing).toEqual(before);
    expect(await runRecalcChecks({ employeeIds: [2], months: [NOV] })).toMatchObject({ pending: 0 });
  });

  it('восстановленная база (348): перерасчёт августа проводится в декабрь и отменяется', async () => {
    const OP = randomUUID();
    const base = closedCalc('95000.00', '2026-08');
    calcState.byKey.set('2|2026-08', base);
    await sql(`INSERT INTO payroll_settlement_operations (operation_id, kind, request_hash) VALUES ($1, 'backfill', $2)`, [OP, 'f'.repeat(64)]);
    const [version] = await sql(`INSERT INTO payroll_calc_versions (employee_id, month, revision, kind, organization, net, result_hash,
                                   payload, reasons, label, operation_id, item_key)
                                 VALUES (2, '2026-08-01', 1, 'backfill', 'su10', 95000, $1, $2::jsonb, '[]', 'восстановленная база', $3, '2:v')
                                 RETURNING id`, [sha256Json(base), JSON.stringify({ calc: base }), OP]);
    await sql(`INSERT INTO payroll_settlement_movements (employee_id, organization, ref_month, registered_month, kind, amount, version_id,
                 details, operation_id, item_key)
               VALUES (2, 'su10', '2026-08-01', '2026-08-01', 'accrual', 95000, $1, '{}', $2, '2:a'),
                      (2, 'su10', '2026-08-01', '2026-08-01', 'fix_difference', -95000, NULL, '{}', $2, '2:f')`, [version.id, OP]);
    // Оклад 95 000 → 160 000 задним числом: +65 000 ожидает.
    setCalc(2, '2026-08', '160000.00');
    await runRecalcChecks({ employeeIds: [2], months: ['2026-08'] });
    const [check] = await loadChecks([2], { state: 'pending' });
    expect(check).toMatchObject({ month: '2026-08', kind: 'recalc', delta: '65000.00' });
    const POST = randomUUID();
    expect(await decideRecalcs({
      decision: 'post', operationId: POST, userId: USER, today: DEC,
      items: [{ employee_id: 2, month: '2026-08', kind: 'recalc', live_hash: check.live_hash, delta: '65000.00' }],
    })).toMatchObject({ done: [{ registered_month: DEC }], refused: [] });
    expect((await getSettlementColumns([2], [DEC])).get(2)).toMatchObject({
      recalc: '65000.00', month: { debts: [{ ref_month: '2026-08', amount: '65000.00' }] },
    });
    // В остатке декабря у 1С — «долги прошлых месяцев» (этап 2).
    const [api] = (await listPayrollRemainder({ month: DEC, organizationInn: null, employeeIds: [2], afterId: null, limit: 10 },
      { requireApproval: true })).rows;
    expect(api.reasons).toContain('prior_positions');

    await reverseOperation({ employeeId: 2, originalOperationId: POST, operationId: randomUUID(), userId: USER });
    expect(await sql(`SELECT revision, kind, net::text FROM payroll_calc_versions WHERE employee_id = 2 AND month = '2026-08-01'
                       ORDER BY revision`)).toEqual([
      { revision: 1, kind: 'backfill', net: '95000.00' }, { revision: 2, kind: 'recalc', net: '160000.00' },
      { revision: 3, kind: 'recalc', net: '95000.00' },
    ]);
    expect((await getSettlementColumns([2], [DEC])).get(2)!.month!.debts).toEqual([]);
    expect(await sql(`SELECT payable_month FROM payroll_settlement_positions WHERE employee_id = 2 AND ref_month = '2026-08-01'`))
      .toEqual([{ payable_month: null }]);
    calcState.byKey.delete('2|2026-08');
  });

  it('долг выплачен ведомостью декабря: остаток 0, закрепление само зачитывает выплату в долг (решение 15.12)', async () => {
    setCalc(2, '2026-08', '160000.00');
    await runRecalcChecks({ employeeIds: [2], months: ['2026-08'] });
    const [check] = await loadChecks([2], { state: 'pending' });
    expect(check).toMatchObject({ month: '2026-08', delta: '65000.00' });
    await decideRecalcs({
      decision: 'post', operationId: randomUUID(), userId: USER, today: DEC,
      items: [{ employee_id: 2, month: '2026-08', kind: 'recalc', live_hash: check.live_hash, delta: '65000.00' }],
    });
    // Декабрь: «Сумма» 160 000; 1С заплатила аванс 60 000 и «Премией» 165 000 = остаток своего месяца 100 000 + долг 65 000.
    setCalc(2, DEC, '160000.00');
    await payout(2, DEC, 'Аванс', '60000.00');
    await payout(2, DEC, 'Премии', '165000.00');
    const [row] = (await previewFixation({ month: DEC, organizationInn: null, employeeIds: [2], afterId: null, limit: 10 })).rows;
    expect(row).toMatchObject({
      status: 'ready', own: '-65000.00', debts: '65000.00', remainder: '0.00', allocatable: '65000.00', position: '0.00',
      carry_default: null,
    });

    const before = await count('payroll_settlement_movements');
    await applyFixation({ month: DEC, operationId: randomUUID(), userId: USER, items: [{ employee_id: 2, fix_hash: row.fix_hash!, carry: false }] });
    expect(await sql(`SELECT to_char(ref_month, 'YYYY-MM') AS ref, amount::text FROM payroll_settlement_movements
                       WHERE employee_id = 2 AND kind = 'allocation' ORDER BY ref_month`))
      .toEqual([{ ref: '2026-08', amount: '-65000.00' }, { ref: DEC, amount: '65000.00' }]);
    // Начисление, выплата и две ноги зачёта; «не переносить» не нужен — свой месяц после зачёта 0.
    expect(await count('payroll_settlement_movements')).toBe(before + 4);
    const history = await getSettlementHistory(2, '2027-01');
    expect(history.months.find(month => month.month === '2026-08')).toMatchObject({ position: '0.00', payable_month: null });
    expect(history.months.find(month => month.month === DEC)).toMatchObject({
      position: '0.00', fixed_remainder: '0.00', closing: { debt: '0.00' },
    });
    calcState.byKey.delete('2|2026-08');
  });

  it('«К выплате» действует — закрепить нельзя; 1С взяла и заплатила — можно, 1С видит «выплачено»', async () => {
    setCalc(3, NOV, '100000.00');
    await payout(3, NOV, 'Аванс', '40000.00');
    const fix3 = async () => (await previewFixation({ month: NOV, organizationInn: null, employeeIds: [3], afterId: null, limit: 10 })).rows[0];
    const remainder3 = async () => (await listPayrollRemainder(
      { month: NOV, organizationInn: null, employeeIds: [3], afterId: null, limit: 10 }, { requireApproval: true },
    )).rows[0];
    expect((await approveRemainders(NOV, [{ employee_id: 3, remainder: '60000.00' }], USER)).accepted).toHaveLength(1);
    expect((await fix3()).blocks).toContain('approval_active');

    const G = 'ab000000-0000-4000-8000-000000000003';
    const sent = await remainder3();
    expect(sent).toMatchObject({ ready: true, remainder: '60000.00' });
    expect((await ackRemainders({
      month: NOV, docGuid: G, documentRef: 'ПР-3', rows: [{ employee_id: 3, remainder: '60000.00', content_hash: sent.content_hash }], keyId: null,
    })).accepted).toHaveLength(1);
    expect((await fix3()).blocks).toContain('export_pending');

    await payout(3, NOV, 'Премии', '60000.00', G);
    const ready = await fix3();
    expect(ready).toMatchObject({ status: 'ready', remainder: '0.00', blocks: [] });
    expect((await applyFixation({
      month: NOV, operationId: randomUUID(), userId: USER,
      items: [{ employee_id: 3, fix_hash: ready.fix_hash!, carry: false }],
    })).fixed).toHaveLength(1);
    expect(await remainder3()).toMatchObject({ ready: false, reasons: ['period_fixed'], export_state: 'paid' });
  });

  it('закрепление декабря: перенос зачтён до 0 двумя ногами, позиция ноября закрыта', async () => {
    const [row] = (await previewFixation({ month: DEC, organizationInn: null, employeeIds: [1], afterId: null, limit: 10 })).rows;
    expect(row).toMatchObject({ remainder: '99434.00', absorbed: '17441.00' });
    await applyFixation({
      month: DEC, operationId: randomUUID(), userId: USER,
      items: [{ employee_id: 1, fix_hash: row.fix_hash!, carry: false }],
    });
    expect(await sql(`SELECT to_char(ref_month, 'YYYY-MM') AS ref, kind, amount::text FROM payroll_settlement_movements
                       WHERE employee_id = 1 AND kind = 'offset' ORDER BY ref_month`))
      .toEqual([{ ref: NOV, kind: 'offset', amount: '17441.00' }, { ref: DEC, kind: 'offset', amount: '-17441.00' }]);
    const history = await getSettlementHistory(1, '2027-01');
    const nov = history.months.find(month => month.month === NOV)!;
    const dec = history.months.find(month => month.month === DEC)!;
    expect(nov).toMatchObject({ position: '0.00', payable_month: null, carry: '0.00' });
    expect(dec).toMatchObject({ position: '0.00', fixed_remainder: '99434.00', closing: { debt: '0.00', overpay: '0.00' } });
    // После закрепления декабря перенос ноября не меняется (409), новые движения регистрируются в январе.
    await expect(setCarry({ employeeId: 1, refMonth: NOV, carry: false, operationId: randomUUID(), userId: USER }))
      .rejects.toMatchObject({ status: 409, code: 'month_fixed' });
    expect(history.registration_month).toBe('2027-01');
    // Вид операции у каждого движения: «Отменить» в карточке — только у проведения, «Уже учтено» и зачёта.
    const kinds = new Set(history.movements.map(movement => history.operation_kinds[movement.operation_id]));
    expect([...kinds].sort()).toEqual(['fix', 'recalc_post', 'reverse']);
  });

  it('перенос 348: «было» — восстановленная база, позиция 0, разница «ожидает»; повтор — без задвоения; непосчитанный '
    + 'месяц — сотрудник не трогается', async () => {
    await sql(read('348_payroll_terms_recalcs.sql'));
    await sql(`INSERT INTO employees (id, full_name, employment_status, org_department_id, hire_date) VALUES
      (4, 'Оклад Задним Числом', 'active', $1, '2025-01-01'), (5, 'Без Табеля', 'active', $1, '2025-01-01')`, [D1]);
    await sql(`INSERT INTO employee_assignments VALUES (4, $1, '2025-01-01', NULL), (5, $1, '2025-01-01', NULL)`, [D1]);
    const previousTerms = JSON.stringify([{ effective_from: '2025-01-01', effective_to: null, calc_type: 'salary',
      monthly_salary: '95000.00', hourly_rate: null, bonus_amount: null, proration_rounding: 'ruble' }]);
    // Правка 04.12: оклад 95 000 → 160 000 с 01.08; август выплачен (статья 1С), сентябрь — ведомостью до правки.
    const [record] = await sql(`INSERT INTO payroll_terms_recalcs (employee_id, effective_from, previous_terms, paid_months_1c, created_at)
      VALUES (4, '2026-08-01', $1::jsonb, ARRAY['2026-08-01'::date], '2026-12-04T09:00:00Z') RETURNING id`, [previousTerms]);
    await sql(`INSERT INTO payroll_terms_recalcs (employee_id, effective_from, previous_terms, paid_months_1c, created_at)
      VALUES (5, '2026-08-01', $1::jsonb, ARRAY['2026-08-01'::date], '2026-12-04T09:00:00Z')`, [previousTerms]);
    for (const month of ['2026-08', '2026-09']) {
      setCalc(4, month, '160000.00');
      calcState.previous.set(`4|${month}`, { ...closedCalc('95000.00', month), net: '95000.00' });
    }
    await payout(4, '2026-08', 'Зарплата за месяц', '95000.00');
    await payout(4, '2026-09', 'Зарплата за месяц', '90000.00');
    await payout(5, '2026-08', 'Зарплата за месяц', '95000.00');

    const plans = await planBackfill([4, 5]);
    expect(plans.map(plan => ({ id: plan.employee_id, ok: plan.ok, lines: plan.lines.map(line => [line.month, line.status, line.was,
      line.became, line.difference, line.paid]) }))).toEqual([
      { id: 4, ok: true, lines: [
        ['2026-08', 'ready', '95000.00', '160000.00', '65000.00', '95000.00'],
        ['2026-09', 'ready', '95000.00', '160000.00', '65000.00', '90000.00'],
      ] },
      { id: 5, ok: false, lines: [['2026-08', 'failed', null, null, null, null]] },
    ]);

    expect(await applyBackfillEmployee(plans[0])).toMatchObject({ status: 'applied', months: ['2026-08', '2026-09'] });
    expect(await applyBackfillEmployee(plans[1])).toMatchObject({ status: 'skipped' });
    // Повтор того же плана: операция уже есть — ничего не прибавилось.
    const movementsBefore = await count('payroll_settlement_movements');
    expect(await applyBackfillEmployee(plans[0])).toMatchObject({ status: 'replayed' });
    expect(await count('payroll_settlement_movements')).toBe(movementsBefore);

    expect(await sql(`SELECT to_char(month, 'YYYY-MM') AS month, revision, kind, net::text, label, source_ref
                        FROM payroll_calc_versions WHERE employee_id = 4 ORDER BY month`)).toEqual([
      { month: '2026-08', revision: 1, kind: 'backfill', net: '95000.00', label: 'восстановленная база', source_ref: record.id },
      { month: '2026-09', revision: 1, kind: 'backfill', net: '95000.00', label: 'восстановленная база', source_ref: record.id },
    ]);
    // Позиции 0: сентябрь недоплачен 5 000 по «было» — своё расхождение закрыто, не долг.
    expect(await sql(`SELECT to_char(ref_month, 'YYYY-MM') AS month, sum(amount)::text AS balance FROM payroll_settlement_movements
                        WHERE employee_id = 4 GROUP BY ref_month ORDER BY ref_month`))
      .toEqual([{ month: '2026-08', balance: '0.00' }, { month: '2026-09', balance: '0.00' }]);
    expect(await sql('SELECT employee_id, settled_at IS NOT NULL AS settled FROM payroll_terms_recalcs ORDER BY employee_id'))
      .toEqual([{ employee_id: 4, settled: true }, { employee_id: 5, settled: false }]);
    // Разница «стало − было» — в «Ожидают» с основанием «условия», ничего не проведено само.
    const checks = await loadChecks([4], { state: 'pending' });
    expect(checks.map(check => [check.month, check.kind, check.delta, check.reasons])).toEqual([
      ['2026-08', 'recalc', '65000.00', ['terms']],
      ['2026-09', 'recalc', '65000.00', ['terms']],
    ]);
    expect(await planBackfill([4])).toEqual([]);
  });
});
