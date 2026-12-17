import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

// «Остаток к выплате» для 1С на настоящем PostgreSQL: состав (подрядчик, «не выгружать в 1С», не работавший в месяце,
// уволенный с ведомостью), организация за месяц (перевод СУ-10 → СМ), фильтры и порции, ведомости месяца начисления
// (перенос строки), «ЗП к выплате», похожая ведомость без сотрудника; сквозной «прочитать → «Премии» по API →
// перечитать = 0,00» и повтор той же ведомости; один снимок БД на порцию; «К выплате» (391): отправка, ворота для 1С,
// аванс после отправки, снятие, «Премии» после отправки; объект табелирования строки; подтверждение 1С (394): взяла →
// exported, удержание или снятие → changed, «Премии» той ведомости → paid, удержание после выплаты → changed с минусом;
// удержания 1С (413) за ноябрь: приём снимка (повтор, конфликт версии, устаревший, dry_run, занято), подключение
// организации, «нет снимка» против пустого, ненайденная и чужая строка, дубль с удержанием ФОТ, «К выплате» → ACK →
// «Премия» с удержанием → changed → ведомость → paid; по одному сотруднику (423): только его строки, версии в обе
// стороны, опоздавший снимок, смена ID_FOT ↔ код физлица, «нет снимка»; «Блокировка премии» (420): блок перебивает отметку, «К выплате»
// заблокированному — отказ, взятое до блока 1С проводит, ACK на A после изменения до B — отказ без суммы, остальные
// строки и экран без ворот — байт-в-байт.
// Расчёт ФОТ и режим табелирования замоканы (его правила — свои тесты), postgres.js — настоящий (снимок). Запускается
// только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД.

const PG_URL = process.env.FOT_TEST_PG_URL;
vi.hoisted(() => {
  if (process.env.FOT_TEST_PG_URL) process.env.DATABASE_URL = process.env.FOT_TEST_PG_URL;
});

const ARCHIVE = 'f0000000-0000-4000-8000-000000000000';
const calcState = vi.hoisted(() => ({
  byEmployee: new Map<number, unknown>(),
  during: null as null | (() => Promise<void>),
}));

vi.mock('./payroll-calc.service.js', () => ({
  getPayoutForEmployees: vi.fn(async (ids: number[]) => {
    if (calcState.during) await calcState.during();
    return new Map(ids.filter(id => calcState.byEmployee.has(id)).map(id => [id, calcState.byEmployee.get(id)]));
  }),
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
// Режим табелирования месяца (его правила — свои тесты): Иванов — закреплённый объект, Петров — «Офис», Асанов — объект,
// которого нет в справочнике; остальные без режима — по СКУД.
const OBJ = 'd0000000-0000-4000-8000-000000000000';
vi.mock('../timesheet-export-mode.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../timesheet-export-mode.service.js')>()),
  resolveExportModes: vi.fn(async (ids: number[]) => {
    const modes = new Map([
      [1, { mode: 'object', pinnedObjectId: 'd0000000-0000-4000-8000-000000000000', source: 'employee_explicit' }],
      [2, { mode: 'current_activity', pinnedObjectId: null, source: 'employee_explicit' }],
      [7, { mode: 'object', pinnedObjectId: 'd1000000-0000-4000-8000-000000000000', source: 'employee_explicit' }],
    ]);
    return new Map(ids.flatMap(id => (modes.has(id) ? [[id, modes.get(id)!]] : [])));
  }),
}));
vi.mock('./payroll-1c-payouts.api-lines.js', () => ({
  resolvePayoutApiLines: vi.fn(async (doc: { lines: Array<{ lineKey: string; idFot: number | null }> }) => doc.lines.map(line => (
    line.idFot !== null
      ? { lineKey: line.lineKey, employeeId: line.idFot, resolution: 'auto_id_fot', reason: 'API 1С: по ID_FOT', warning: null }
      : { lineKey: line.lineKey, employeeId: null, resolution: 'unmatched', reason: 'API 1С: нет в ФОТ — без сотрудника', warning: null }
  ))),
}));

import { closeDb } from '../../config/postgres.js';
import { getPayoutForEmployees, type IPayrollCalcClosed } from './payroll-calc.service.js';
import { OFFICE_OBJECT, UNKNOWN_OBJECT } from '../staff-month-1c.rules.js';
import { resolveExportModes } from '../timesheet-export-mode.service.js';
import { applyPayoutsApi } from './payroll-1c-payouts.api.service.js';
import { listPayrollRemainder, listRemainderExports, type IRemainderFilters } from './payroll-remainder-1c.service.js';
import { ackRemainders } from './payroll-remainder-ack.service.js';
import { approveRemainders, listRemainderApprovals, revokeRemainderApprovals } from './payroll-remainder-approvals.service.js';
import { applyFssApi } from './payroll-fss.api.service.js';
import { copyFssLine, deleteFssCopy, editFssLine } from './payroll-fss.edit.js';
import type { IFssLineFields } from './payroll-fss.edit.rules.js';
import { getFssRegistry, listEmployeeFssSalary, listFssRegistries } from './payroll-fss.journal.js';
import { applyDeductionsSnapshot } from './payroll-1c-deductions.api.service.js';
import { applyDeductionsEmployee } from './payroll-1c-deductions.employee-api.service.js';
import {
  addRemainderBlock,
  blockRemainderMonth,
  deleteRemainderBlock,
  findRemainderBlock,
  listMonthRemainderBlocks,
  listRemainderBlocks,
  updateRemainderBlock,
} from './payroll-remainder-blocks.service.js';
import { parseDeductionEmployeeMessage, parseDeductionSnapshot } from './payroll-1c-deductions.rules.js';
import { loadDeductions1c } from './payroll-1c-deductions.service.js';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../../docs/migrations/${name}`, import.meta.url)), 'utf8');
let raw: Pool | null = null;
const sql = async (text: string, params: unknown[] = []) => (await raw!.query(text, params)).rows;

const ROOT = '00000000-0000-4000-8000-000000000000';
const SU10 = '2cd8a403-6454-408b-9c2b-8a2db65c7511';
const SM = '6c4a3726-4ba9-4550-9978-c5ff50e4f77b';
const D1 = 'a1000000-0000-4000-8000-000000000000';
const D2 = 'a2000000-0000-4000-8000-000000000000';
const CONTR = 'c0000000-0000-4000-8000-000000000000';
const DC = 'c1000000-0000-4000-8000-000000000000';
const G_AV = '11111111-1111-4111-8111-111111111111';
const G_UV = '22222222-2222-4222-8222-222222222222';
const G_PR = '33333333-3333-4333-8333-333333333333';
const G_PR8 = '44444444-4444-4444-8444-444444444444';
const INN_SU10 = '7736255508';
const INN_SM = '7705794997';

interface ILine { name: string; amount: string; idFot?: number }
const xmlDoc = (input: { guid: string; version: number; number: string; method: string; day?: number; month?: number; lines: ILine[] }) => {
  const total = input.lines.reduce((sum, line) => sum + Math.round(Number(line.amount) * 100), 0) / 100;
  return `<документ><имя_док>ВедомостьНаВыплатуЗарплатыВБанк</имя_док><организация_инн>${INN_SU10}</организация_инн>
    <организация_имя>ООО "СУ-10"</организация_имя><Док_Гуид>${input.guid}</Док_Гуид><Док_Версия>${input.version}</Док_Версия>
    <Док_Номер>${input.number}</Док_Номер><Док_Дата><Год>2026</Год><Мес>${input.month ?? 10}</Мес><День>${input.day ?? 20}</День></Док_Дата>
    <ПериодРегистрации><Год>2026</Год><Мес>${input.month ?? 10}</Мес><День>1</День></ПериодРегистрации>
    <СпособВыплаты>${input.method}</СпособВыплаты><СуммаПоДокументу>${total.toFixed(2)}</СуммаПоДокументу>
    <Зарплата>${input.lines.map(line => `<расшифровка><ФизЛицо><наименование>${line.name}</наименование>
      ${line.idFot ? `<ID_FOT>${line.idFot}</ID_FOT>` : ''}</ФизЛицо><КВыплате>${line.amount}</КВыплате></расшифровка>`).join('')}
    </Зарплата></документ>`;
};
const xml = (...docs: string[]) => `<?xml version="1.0" encoding="UTF-8"?><зп_документы_31><имя>ЗарплатаКВыплате_из_ЗУП_Предст_31_В_ЗУП_УПР</имя>
  <версия>1.0</версия><ЗарплатаКВыплатеОрганизаций>${docs.join('')}</ЗарплатаКВыплатеОрганизаций></зп_документы_31>`;
const post = (body: string) => applyPayoutsApi({ xml: body, keyId: null, dryRun: false });

const closedCalc = (net: string): IPayrollCalcClosed => ({
  state: 'closed', quality: 'materialized', basis_ids: [1], version_ids: [1], norm_days: 22,
  period_from: '2026-10-01', period_to: '2026-10-31', worked_days: { workday: 22, dayoff: 0 },
  absences: { vacation: 0, sick: 0, educational_leave: 0 } as IPayrollCalcClosed['absences'],
  rate_allowances: [], terms: [], lines: [{ code: 'contract', amount: net }], deductions: [], accrued: net, deducted: '0.00', net,
  missing: [],
});

const filters = (over: Partial<IRemainderFilters> = {}): IRemainderFilters => ({
  month: '2026-10', organizationInn: null, employeeIds: null, afterId: null, limit: 200, ...over,
});
const NO_GATE = { requireApproval: false };
const byId = async (over: Partial<IRemainderFilters> = {}, requireApproval = false) => {
  const page = await listPayrollRemainder(filters(over), { requireApproval });
  return new Map(page.rows.map(row => [row.employee_id, row]));
};
const USER = 'b0000000-0000-4000-8000-000000000000';

describe.skipIf(!PG_URL)('payroll-remainder-1c — PostgreSQL', () => {
  beforeAll(async () => {
    const { Pool: PgPool } = await import('pg');
    raw = new PgPool({ connectionString: PG_URL, max: 3 });
    await sql(`DROP TABLE IF EXISTS payroll_remainder_blocks, positions, payroll_recalc_checks, payroll_settlement_positions, payroll_settlement_movements,
                 payroll_calc_versions, payroll_settlement_operations, payroll_settlement_access,
                 payroll_1c_deduction_person_versions, payroll_1c_deduction_journal, payroll_1c_deduction_lines, payroll_1c_deduction_snapshots,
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
    await sql(`INSERT INTO skud_objects VALUES ($1, 'ЖК Север', 'Север корпус 2')`, [OBJ]);
    for (const name of ['328_payroll_1c_payouts.sql', '366_payroll_1c_payouts_sm_inn.sql', '367_payroll_payouts_brigade_sheet.sql',
      '379_payroll_1c_payouts_api.sql', '388_payroll_1c_payouts_manual_edit.sql', '389_payroll_1c_payout_lines_added.sql',
      '391_payroll_remainder_approvals.sql', '394_payroll_remainder_exports.sql', '395_payroll_1c_payout_api_receipts.sql',
      '356_payroll_fss_payments.sql', '411_payroll_fss_registries.sql']) {
      await sql(read(name));
    }
    // Удержания 1С (413): виды ФОТ, которые 413 помечает кодом 1С, и удержания ФОТ месяца (признак дубля).
    await sql(`CREATE TABLE payroll_deduction_kinds (id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, name text NOT NULL)`);
    await sql(`INSERT INTO payroll_deduction_kinds (id, name) VALUES (1, 'Займ'), (2, 'Удержание по исп. листу'), (3, 'Алименты'),
                 (4, 'Банковские издержки по исп. листам'), (5, 'Спецодежда')`);
    await sql(`CREATE TABLE staff_deductions (id serial PRIMARY KEY, employee_id int, month date, kind_id int, amount numeric(12,2),
                 violation_date date, deleted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`);
    await sql(`CREATE TABLE payroll_planned_deductions (id serial PRIMARY KEY, employee_id int, kind_id int, amount numeric(12,2),
                 last_month_amount numeric(12,2), month_from date, month_to date, deleted_at timestamptz,
                 created_at timestamptz NOT NULL DEFAULT now())`);
    await sql(read('413_payroll_1c_deductions.sql'));
    await sql(read('413_payroll_1c_deductions.sql'));
    // По одному сотруднику (423); повтор — без ошибок.
    await sql(read('423_payroll_1c_deductions_by_employee.sql'));
    await sql(read('423_payroll_1c_deductions_by_employee.sql'));
    // Взаиморасчёты (416): регистр пуст — остаток без изменений; ворота этапа 1 — payroll-settlement.pg.test.ts.
    await sql(read('416_payroll_settlements.sql'));
    // «Блокировка премии» (420); повтор — без ошибок.
    await sql(read('420_payroll_remainder_blocks.sql'));
    await sql(read('420_payroll_remainder_blocks.sql'));

    await sql(`INSERT INTO user_profiles (id, full_name) VALUES ($1, 'Бухгалтер Ведомостей')`, [USER]);
    await sql(`INSERT INTO org_departments (id, parent_id, name, kind) VALUES
      ($1, NULL, 'Объект', 'object'), ($2, $1, '(СУ-10) ООО СУ-10', NULL), ($3, $1, '(СМ) Служба Механизации', NULL),
      ($4, $2, 'Отдел СУ-10', NULL), ($5, $3, 'Отдел СМ', NULL), ($6, $1, 'Подрядные организации', NULL),
      ($7, $6, 'ООО Подряд', NULL), ($8, $1, 'Уволенные', NULL)`, [ROOT, SU10, SM, D1, D2, CONTR, DC, ARCHIVE]);
    await sql(`INSERT INTO employees (id, full_name, last_name, first_name, employment_status, org_department_id, hire_date,
                 dismissal_date, excluded_from_1c) VALUES
      (1, 'Иванов Иван Иванович', 'Иванов', 'Иван', 'active', $1, '2025-01-01', NULL, false),
      (2, 'Петров Пётр Петрович', 'Петров', 'Пётр', 'active', $2, '2025-01-01', NULL, false),
      (3, 'Подрядов Пётр', 'Подрядов', 'Пётр', 'active', $3, '2025-01-01', NULL, false),
      (4, 'Учет проживания сотрудников', NULL, NULL, 'active', $1, '2025-01-01', NULL, true),
      (5, 'Сидоров Сидор Сидорович', 'Сидоров', 'Сидор', 'fired', $4, '2025-01-01', '2026-09-20', false),
      (6, 'Новиков Ной', 'Новиков', 'Ной', 'active', $1, '2026-11-05', NULL, false),
      (7, 'Асанов Илгор Абужабборович', 'Асанов', 'Илгор', 'active', $1, '2025-01-01', NULL, false),
      (8, 'Кузнецов Кузьма', 'Кузнецов', 'Кузьма', 'active', $1, '2025-01-01', NULL, false),
      (9, 'Орлов Олег', 'Орлов', 'Олег', 'fired', $4, '2025-01-01', '2026-10-10', false),
      (10, 'Механиков Марк', 'Механиков', 'Марк', 'active', $2, '2025-01-01', NULL, false)`, [D1, D2, DC, ARCHIVE]);
    await sql(`INSERT INTO employee_assignments VALUES
      (1, $1, '2025-01-01', NULL), (2, $1, '2025-01-01', '2026-10-15'), (2, $2, '2026-10-16', NULL), (3, $3, '2025-01-01', NULL),
      (4, $1, '2025-01-01', NULL), (5, $1, '2025-01-01', '2026-09-20'), (5, $4, '2026-09-21', NULL), (6, $1, '2026-11-05', NULL),
      (7, $1, '2025-01-01', NULL), (8, $1, '2025-01-01', NULL), (9, $1, '2025-01-01', '2026-10-10'),
      (9, $4, '2026-10-11', NULL), (10, $2, '2025-01-01', NULL)`, [D1, D2, DC, ARCHIVE]);
    await sql(`INSERT INTO employee_dismissal_events (employee_id, from_department_id, dismissal_date)
               VALUES (5, $1, '2026-09-20'), (9, $1, '2026-10-10')`, [D1]);
    // Орлов уволен 10.10: в «Расчётах» октября — по дням до увольнения.
    await sql(`INSERT INTO skud_daily_summary VALUES (9, '2026-10-05', 480)`);

    // Ведомости октября по API: аванс (Асанов — без ID_FOT, строка без сотрудника), увольнение Сидорова.
    const results = await post(xml(
      xmlDoc({ guid: G_AV, version: 1, number: '0000-002909', method: 'Аванс', lines: [
        { name: 'Иванов Иван Иванович', amount: '50000.00', idFot: 1 },
        { name: 'Петров Пётр Петрович', amount: '40000.00', idFot: 2 },
        { name: 'Асанов Илгор Абдужабборович', amount: '25000.00' },
      ] }),
      xmlDoc({ guid: G_UV, version: 1, number: '0000-003042', method: 'Увольнения', lines: [
        { name: 'Сидоров Сидор Сидорович', amount: '10000.00', idFot: 5 },
      ] }),
    ));
    expect(results.map(result => result.action)).toEqual(['new', 'new']);
    // Ведомость из файла за ноябрь со строкой, перенесённой в октябрь (миграция 367): считается в октябре.
    const [file] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                                organization_inn, total_amount, content_hash, revision, origin)
                              VALUES ('55555555-5555-4555-8555-555555555555', '0000-003500', '2026-11-20', '2026-11-01', 'Премии',
                                      $1, 1000, $2, 1, 'file') RETURNING id`, [INN_SU10, 'c'.repeat(64)]);
    await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution,
                 resolution_reason, period_month, period_month_reason)
               VALUES ($1, 1, 'k1', 'Иванов Иван Иванович', 1000, 1, 'confirmed', 'файл', '2026-10-01', 'премия за октябрь')`, [file.id]);
    // «ЗП к выплате» ЗУП2 Кузнецова за октябрь — действует.
    const [toPay] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                                 organization_inn, total_amount, content_hash, revision, origin)
                               VALUES ('66666666-6666-4666-8666-666666666666', '0000000403', '2026-11-10', '2026-10-01',
                                       'Зарплата за месяц', $1, 80000, $2, 1, 'to_pay') RETURNING id`, [INN_SU10, 'd'.repeat(64)]);
    await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution,
                 resolution_reason)
               VALUES ($1, 1, 'k8', 'Кузнецов Кузьма', 80000, 8, 'confirmed', 'ЗП к выплате')`, [toPay.id]);
  });

  beforeEach(() => {
    calcState.during = null;
    calcState.byEmployee = new Map<number, unknown>([
      [1, closedCalc('120000.00')], [2, closedCalc('100000.00')], [5, { state: 'not_closed', reason: 'no_period' }],
      [7, closedCalc('50000.00')], [8, closedCalc('100000.00')], [9, { state: 'not_closed', reason: 'not_covered' }],
      [10, closedCalc('90000.00')],
    ]);
  });

  afterAll(async () => {
    // Заглушки удержаний ФОТ — только этого файла: миграция 402 в следующих файлах правит таблицы, которые найдёт.
    await raw?.query('DROP TABLE IF EXISTS staff_deductions, payroll_planned_deductions').catch(() => undefined);
    await closeDb();
    await raw?.end();
  });

  it('состав, организация месяца, причины, ведомости месяца начисления, строки без сотрудника', async () => {
    const page = await listPayrollRemainder(filters(), NO_GATE);
    expect(page.rows.map(row => row.employee_id)).toEqual([1, 2, 5, 7, 8, 9, 10]);
    expect(getPayoutForEmployees).toHaveBeenLastCalledWith([1, 2, 5, 7, 8, 9, 10], '2026-10', null, undefined, { fixBrigades: false, strictSources: true });
    const rows = new Map(page.rows.map(row => [row.employee_id, row]));
    expect(rows.get(1)).toMatchObject({
      ready: true, reasons: [], remainder: '69000.00', organization: { inn: INN_SU10, name: 'СУ-10' },
    });
    expect(rows.get(1)!.counted_payouts).toEqual([
      { doc_guid: G_AV, doc_version: 1, doc_number: '0000-002909', doc_date: '2026-10-20', amount: '50000.00' },
      { doc_guid: '55555555-5555-4555-8555-555555555555', doc_version: null, doc_number: '0000-003500', doc_date: '2026-11-20', amount: '1000.00' },
    ]);
    expect(page.diagnostics.get(1)).toEqual({
      net: '120000.00', paid: '51000.00', fss: '0.00', deductions_1c: '0.00', payouts: [{ method: 'Аванс', amount: '50000.00' }, { method: 'Премии', amount: '1000.00' }],
    });
    expect(rows.get(2)).toMatchObject({ ready: false, reasons: ['organization_changed'], remainder: null, organization: null });
    expect(rows.get(5)).toMatchObject({ ready: false, reasons: ['not_worked'], organization: { inn: INN_SU10 } });
    expect(rows.get(7)).toMatchObject({ ready: false, reasons: ['unmatched_payout'], remainder: null });
    expect(rows.get(8)).toMatchObject({ ready: false, reasons: ['to_pay_pending'], remainder: null });
    expect(rows.get(9)).toMatchObject({ ready: false, reasons: ['dismissed_in_month'], organization: { inn: INN_SU10 } });
    // СМ пока не подключена к оплате по API — остаток не отдаётся (решение 02.12.2026).
    expect(rows.get(10)).toMatchObject({
      ready: false, reasons: ['organization_not_connected'], remainder: null, organization: { inn: INN_SM, name: 'Служба механизации' },
    });
    expect(page.unmatched).toEqual([expect.objectContaining({
      doc_guid: G_AV, full_name_1c: 'Асанов Илгор Абдужабборович', amount: '25000.00', id_fot_1c: null, organization_inn: INN_SU10,
    })]);
    expect(page.nextAfterId).toBeNull();
  });

  it('объект табелирования (ОВ) — у каждой строки, и у не готовых: режим месяца порции', async () => {
    const rows = await byId();
    expect(resolveExportModes).toHaveBeenLastCalledWith([1, 2, 5, 7, 8, 9, 10], undefined, { month: '2026-10-01' });
    expect(rows.get(1)!.timesheet_object).toEqual({
      mode: 'object', object: { key: OBJ, id: OBJ, name: 'ЖК Север', address: 'Север корпус 2' },
    });
    expect(rows.get(2)!.timesheet_object).toEqual({ mode: 'office', object: OFFICE_OBJECT });
    // Объекта d1… больше нет в справочнике — «Не определён», как в /objects и /staff-month.
    expect(rows.get(7)!.timesheet_object).toEqual({ mode: 'object', object: UNKNOWN_OBJECT });
    for (const id of [5, 8, 9, 10]) expect(rows.get(id)!.timesheet_object).toEqual({ mode: 'skud', object: null });
    expect(Object.keys(rows.get(1)!)).toEqual([
      'employee_id', 'id_all', 'full_name', 'organization', 'timesheet_object', 'month', 'ready', 'reasons', 'remainder',
      'content_hash', 'export_state', 'last_export', 'counted_payouts', 'counted_fss', 'counted_deductions',
    ]);
  });

  it('фильтры: организация, порции по ID_FOT, перепроверка по employee_ids', async () => {
    expect([...(await byId({ organizationInn: INN_SM })).keys()]).toEqual([2, 10]);
    expect([...(await byId({ organizationInn: INN_SU10 })).keys()]).toEqual([1, 2, 5, 7, 8, 9]);
    const first = await listPayrollRemainder(filters({ limit: 2 }), NO_GATE);
    expect([first.rows.map(row => row.employee_id), first.nextAfterId]).toEqual([[1, 2], 2]);
    const second = await listPayrollRemainder(filters({ limit: 2, afterId: 2 }), NO_GATE);
    expect([second.rows.map(row => row.employee_id), second.nextAfterId]).toEqual([[5, 7], 7]);
    const recheck = await listPayrollRemainder(filters({ employeeIds: [8, 1, 3, 6], limit: 1 }), NO_GATE);
    expect([recheck.rows.map(row => row.employee_id), recheck.nextAfterId]).toEqual([[1, 8], null]);
    await expect(listPayrollRemainder(filters({ organizationInn: '1234567890' }), NO_GATE)).rejects.toMatchObject({ code: 'invalid_filter' });
  });

  it('один снимок на порцию: ведомость, записанная во время расчёта, войдёт только в следующее чтение', async () => {
    calcState.during = async () => {
      calcState.during = null;
      const [doc] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                                 organization_inn, total_amount, content_hash, revision, origin)
                               VALUES ('77777777-7777-4777-8777-777777777777', '0000-003600', '2026-10-25', '2026-10-01', 'Премии',
                                       $1, 500, $2, 1, 'file') RETURNING id`, [INN_SU10, 'e'.repeat(64)]);
      await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution,
                   resolution_reason) VALUES ($1, 1, 'k1b', 'Иванов Иван Иванович', 500, 1, 'confirmed', 'файл')`, [doc.id]);
    };
    expect((await byId({ employeeIds: [1] })).get(1)!.remainder).toBe('69000.00');
    expect((await byId({ employeeIds: [1] })).get(1)!.remainder).toBe('68500.00');
    await sql(`DELETE FROM payroll_1c_payout_documents WHERE doc_guid = '77777777-7777-4777-8777-777777777777'`);
  });

  it('«К выплате»: без отметки 1С не видит остаток; отметка — видит; аванс после неё или снятие — опять нет', async () => {
    const G_AV2 = '88888888-8888-4888-8888-888888888888';
    expect((await byId({ employeeIds: [1] }, true)).get(1)).toMatchObject({ ready: false, reasons: ['not_approved'], remainder: null });
    // Экран показал другое число — не отмечается; не готовые и не из списка — со своими причинами.
    const stale = await approveRemainders('2026-10', [
      { employee_id: 1, remainder: '68000.00' }, { employee_id: 8, remainder: '20000.00' }, { employee_id: 3, remainder: '100.00' },
    ], USER);
    expect(stale).toEqual({ accepted: [], rejected: [
      { employee_id: 1, reasons: ['changed'], remainder: '69000.00' },
      { employee_id: 8, reasons: ['to_pay_pending'], remainder: null },
      { employee_id: 3, reasons: ['not_in_list'], remainder: null },
    ] });
    expect(await listRemainderApprovals('2026-10')).toEqual([]);

    const done = await approveRemainders('2026-10', [{ employee_id: 1, remainder: '69000.00' }], USER);
    expect(done.accepted).toEqual([{ employee_id: 1, amount: '69000.00', net: '120000.00', paid: '51000.00', fss: '0.00', deductions_1c: '0.00' }]);
    expect(await listRemainderApprovals('2026-10')).toEqual([expect.objectContaining({
      employee_id: 1, amount: '69000.00', net: '120000.00', paid: '51000.00', approved_by_name: 'Бухгалтер Ведомостей',
    })]);
    expect((await byId({ employeeIds: [1] }, true)).get(1)).toMatchObject({ ready: true, reasons: [], remainder: '69000.00' });

    // Аванс после отправки (ведомость из файла: её можно удалить в конце) — остаток другой, 1С его не получит, пока не
    // отправят заново.
    const [advance] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                                   organization_inn, total_amount, content_hash, revision, origin)
                                 VALUES ($1, '0000-003100', '2026-10-25', '2026-10-01', 'Аванс', $2, 9000, $3, 1, 'file')
                                 RETURNING id`, [G_AV2, INN_SU10, 'f'.repeat(64)]);
    await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution,
                 resolution_reason) VALUES ($1, 1, 'k1c', 'Иванов Иван Иванович', 9000, 1, 'confirmed', 'файл')`, [advance.id]);
    expect((await byId({ employeeIds: [1] }, true)).get(1)).toMatchObject({ ready: false, reasons: ['not_approved'], remainder: null });
    await approveRemainders('2026-10', [{ employee_id: 1, remainder: '60000.00' }], USER);
    expect((await byId({ employeeIds: [1] }, true)).get(1)).toMatchObject({ ready: true, remainder: '60000.00' });

    // Снять с выплаты — снова not_approved; повторное снятие ничего не снимает.
    expect(await revokeRemainderApprovals('2026-10', [1, 2])).toEqual([1]);
    expect(await revokeRemainderApprovals('2026-10', [1])).toEqual([]);
    expect((await byId({ employeeIds: [1] }, true)).get(1)).toMatchObject({ reasons: ['not_approved'] });
    await sql(`DELETE FROM payroll_1c_payout_documents WHERE doc_guid = $1`, [G_AV2]);
  });

  it('сквозной: остаток → «Премии» по API → 0,00; повтор той же ведомости ничего не удваивает', async () => {
    expect((await approveRemainders('2026-10', [{ employee_id: 1, remainder: '69000.00' }], USER)).accepted).toHaveLength(1);
    const before = (await byId({ employeeIds: [1] }, true)).get(1)!;
    expect(before.remainder).toBe('69000.00');
    const premium = xml(xmlDoc({ guid: G_PR, version: 1, number: '0000-003283', method: 'Премии', day: 30, lines: [
      { name: 'Иванов Иван Иванович', amount: before.remainder!, idFot: 1 },
    ] }));
    expect((await post(premium)).map(result => result.action)).toEqual(['new']);
    // Как читает 1С (с воротами): выплаты уже другие, но 0,00 отдаётся — проверка «мои "Премии" учтены».
    const after = (await byId({ employeeIds: [1] }, true)).get(1)!;
    expect(after).toMatchObject({ ready: true, remainder: '0.00' });
    expect(after.counted_payouts).toContainEqual({
      doc_guid: G_PR, doc_version: 1, doc_number: '0000-003283', doc_date: '2026-10-30', amount: '69000.00',
    });
    // Таймаут в 1С — та же ведомость с той же версией ещё раз.
    expect((await post(premium)).map(result => result.action)).toEqual(['unchanged']);
    expect((await byId({ employeeIds: [1] })).get(1)!.remainder).toBe('0.00');
  });

  it('«ЗП к выплате»: пока действует — остаток не отдаётся; «Премии» по API её снимают — остаток вырастает', async () => {
    expect((await byId({ employeeIds: [8] })).get(8)).toMatchObject({ reasons: ['to_pay_pending'], remainder: null });
    await post(xml(xmlDoc({ guid: G_PR8, version: 1, number: '0000-003284', method: 'Премии', day: 30, lines: [
      { name: 'Кузнецов Кузьма', amount: '20000.00', idFot: 8 },
    ] })));
    // Без блокировки 1С заплатила бы 20 000 «Премиями» по остатку 100 000 − 80 000, а после снятия строки ЗУП2 — ещё 80 000.
    expect((await byId({ employeeIds: [8] })).get(8)).toMatchObject({ ready: true, reasons: [], remainder: '80000.00' });
  });

  it('подтверждение 1С: взяла → exported; удержание, снятие → changed; новая ведомость и исправленная сумма — подтверждаются заново; «Премии» → paid; минус → changed', async () => {
    const G_ACK = '9A9A9A9A-9A9A-4A9A-8A9A-9A9A9A9A9A9A';
    const KEY = 'e0000000-0000-4000-8000-000000000000';
    await sql('INSERT INTO data_api_keys (id) VALUES ($1)', [KEY]);
    const gated = async () => (await byId({ employeeIds: [8] }, true)).get(8)!;
    const ack = (rows: Array<{ employee_id: number; remainder: string; content_hash: string }>) => ackRemainders({
      month: '2026-10', docGuid: G_ACK, documentRef: 'ПР-77', rows, keyId: KEY,
    });

    // Кузнецов после «Премий» 20 000: остаток 80 000, но «К выплате» не отправлен — 1С его не берёт.
    const notSent = await gated();
    expect(notSent).toMatchObject({ ready: false, reasons: ['not_approved'], export_state: 'not_ready', last_export: null });
    expect(await ack([{ employee_id: 8, remainder: '80000.00', content_hash: notSent.content_hash }])).toEqual({
      accepted: [],
      rejected: [{ employee_id: 8, code: 'not_ready', remainder: null, reasons: ['not_approved'], content_hash: notSent.content_hash, export_state: 'not_ready' }],
    });

    await approveRemainders('2026-10', [{ employee_id: 8, remainder: '80000.00' }], USER);
    const sent = await gated();
    expect(sent).toMatchObject({ ready: true, remainder: '80000.00', export_state: 'ready', last_export: null });
    expect(sent.content_hash).not.toBe(notSent.content_hash);

    // Устаревший хеш, другой остаток, не из остатка месяца — не принимаются, в ответе — строка сейчас.
    const stale = await ack([
      { employee_id: 8, remainder: '80000.00', content_hash: '0'.repeat(64) },
      { employee_id: 3, remainder: '100.00', content_hash: '0'.repeat(64) },
      { employee_id: 999, remainder: '100.00', content_hash: '0'.repeat(64) },
    ]);
    expect(stale.accepted).toEqual([]);
    expect(stale.rejected).toEqual([
      { employee_id: 8, code: 'changed', remainder: '80000.00', reasons: [], content_hash: sent.content_hash, export_state: 'ready' },
      { employee_id: 3, code: 'not_found', remainder: null, reasons: [], content_hash: null, export_state: null },
      { employee_id: 999, code: 'not_found', remainder: null, reasons: [], content_hash: null, export_state: null },
    ]);
    expect((await ack([{ employee_id: 8, remainder: '79000.00', content_hash: sent.content_hash }])).rejected)
      .toEqual([expect.objectContaining({ employee_id: 8, code: 'changed', remainder: '80000.00' })]);
    expect(await sql('SELECT count(*)::int AS n FROM payroll_remainder_exports')).toEqual([{ n: 0 }]);

    // Взяла: строка записана с суммами и ключом; повтор — та же дата подтверждения, без второй строки.
    const taken = await ack([{ employee_id: 8, remainder: '80000.00', content_hash: sent.content_hash }]);
    expect(taken).toEqual({ accepted: [{ employee_id: 8, remainder: '80000.00', acked_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) }], rejected: [] });
    expect((await ack([{ employee_id: 8, remainder: '80000.00', content_hash: sent.content_hash }])).accepted).toEqual(taken.accepted);
    expect(await sql(`SELECT employee_id, to_char(month, 'YYYY-MM-DD') AS month, doc_guid::text AS doc_guid, document_ref,
                             remainder::text AS remainder, net::text AS net, paid::text AS paid, content_hash, data_api_key_id::text AS key
                        FROM payroll_remainder_exports`)).toEqual([{
      employee_id: 8, month: '2026-10-01', doc_guid: G_ACK.toLowerCase(), document_ref: 'ПР-77', remainder: '80000.00',
      net: '100000.00', paid: '20000.00', content_hash: sent.content_hash, key: KEY,
    }]);
    const lastExport = { doc_guid: G_ACK.toLowerCase(), document_ref: 'ПР-77', remainder: '80000.00', acked_at: taken.accepted[0].acked_at };
    expect(await gated()).toMatchObject({ export_state: 'exported', content_hash: sent.content_hash, last_export: lastExport });
    // Без ворот (экран ФОТ) состояние то же: подтверждение — 1С.
    expect((await byId({ employeeIds: [8] })).get(8)!.export_state).toBe('exported');
    expect(await listRemainderExports('2026-10')).toEqual([{
      employee_id: 8, ...lastExport, net: '100000.00', paid: '20000.00', fss: '0.00', deductions_1c: '0.00', consumed: false,
    }]);

    // Удержание до проведения ведомости — changed (1С исправляет или не проводит); убрали — снова exported.
    calcState.byEmployee.set(8, closedCalc('95000.00'));
    expect(await gated()).toMatchObject({ ready: false, reasons: ['not_approved'], export_state: 'changed' });
    expect((await byId({ employeeIds: [8] })).get(8)).toMatchObject({ remainder: '75000.00', export_state: 'changed' });
    calcState.byEmployee.set(8, closedCalc('100000.00'));
    expect(await gated()).toMatchObject({ export_state: 'exported' });
    // Снятие «К выплате» — changed; отправили заново с той же суммой — exported.
    await revokeRemainderApprovals('2026-10', [8]);
    expect(await gated()).toMatchObject({ export_state: 'changed' });
    await approveRemainders('2026-10', [{ employee_id: 8, remainder: '80000.00' }], USER);
    expect(await gated()).toMatchObject({ export_state: 'exported' });

    // Ведомость удалили в 1С, остаток взят в новую: её подтверждение принимается и становится последним.
    const G_NEW = '9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b';
    const ackNew = (rows: Array<{ employee_id: number; remainder: string; content_hash: string }>) => ackRemainders({
      month: '2026-10', docGuid: G_NEW, documentRef: 'ПР-78', rows, keyId: KEY,
    });
    expect((await ackNew([{ employee_id: 8, remainder: '80000.00', content_hash: sent.content_hash }])).accepted).toHaveLength(1);
    // Оба подтверждения — в одну секунду: последнее решает время до микросекунд, а не ГУИД (9a… < 9b…).
    await sql(`UPDATE payroll_remainder_exports
                  SET acked_at = date_trunc('second', now()) - interval '1 hour'
                               + CASE WHEN doc_guid = $1 THEN interval '500 ms' ELSE interval '100 ms' END
                WHERE employee_id = 8`, [G_NEW]);
    expect(await gated()).toMatchObject({
      export_state: 'exported', last_export: expect.objectContaining({ doc_guid: G_NEW, document_ref: 'ПР-78' }),
    });

    // Удержание до проведения, бухгалтер отправил новый остаток: changed → 1С исправляет строку и подтверждает заново.
    calcState.byEmployee.set(8, closedCalc('95000.00'));
    await approveRemainders('2026-10', [{ employee_id: 8, remainder: '75000.00' }], USER);
    const fixed = await gated();
    expect(fixed).toMatchObject({ ready: true, remainder: '75000.00', export_state: 'changed' });
    const ackedAt = async () => (await sql(
      'SELECT acked_at::text AS at FROM payroll_remainder_exports WHERE employee_id = 8 AND doc_guid = $1', [G_NEW],
    ))[0].at as string;
    const before = await ackedAt();
    expect((await ackNew([{ employee_id: 8, remainder: '75000.00', content_hash: fixed.content_hash }])).accepted)
      .toEqual([expect.objectContaining({ employee_id: 8, remainder: '75000.00' })]);
    expect(await sql(`SELECT remainder::text AS remainder, net::text AS net, paid::text AS paid, content_hash
                        FROM payroll_remainder_exports WHERE employee_id = 8 AND doc_guid = $1`, [G_NEW])).toEqual([{
      remainder: '75000.00', net: '95000.00', paid: '20000.00', content_hash: fixed.content_hash,
    }]);
    expect(await ackedAt()).not.toBe(before);
    const lastNew = (await gated()).last_export;
    expect(await gated()).toMatchObject({ export_state: 'exported', last_export: { doc_guid: G_NEW, remainder: '75000.00' } });

    // 1С провела и прислала новую ведомость — paid; подтверждать её же поздно.
    await post(xml(xmlDoc({ guid: G_NEW, version: 1, number: 'ПР-78', method: 'Премии', day: 31, lines: [
      { name: 'Кузнецов Кузьма', amount: '75000.00', idFot: 8 },
    ] })));
    const paid = await gated();
    expect(paid).toMatchObject({ ready: true, remainder: '0.00', export_state: 'paid', last_export: lastNew });
    expect(paid.counted_payouts.map(payout => payout.doc_guid)).toContain(G_NEW);
    expect(await listRemainderExports('2026-10')).toEqual([expect.objectContaining({ employee_id: 8, doc_guid: G_NEW, consumed: true })]);
    expect((await ackNew([{ employee_id: 8, remainder: '75000.00', content_hash: fixed.content_hash }])).rejected)
      .toEqual([expect.objectContaining({ employee_id: 8, code: 'already_counted', remainder: '0.00', export_state: 'paid' })]);

    // Удержание после выплаты — переплата: changed с минусом.
    calcState.byEmployee.set(8, closedCalc('90000.00'));
    expect(await gated()).toMatchObject({ ready: true, remainder: '-5000.00', export_state: 'changed' });
    // Доплата после выплаты: пока бухгалтер не отправил — changed, отправил — снова ready.
    calcState.byEmployee.set(8, closedCalc('98000.00'));
    expect(await gated()).toMatchObject({ ready: false, export_state: 'changed' });
    await approveRemainders('2026-10', [{ employee_id: 8, remainder: '3000.00' }], USER);
    expect(await gated()).toMatchObject({ ready: true, remainder: '3000.00', export_state: 'ready' });
  });
  // Реестр прямых выплат ФСС (411): из 1С по API — без галочек; копия на часть дней с галочкой «Отражать в ЗП» —
  // вычитается из остатка для 1С, «К выплате» и подтверждение 1С хранят ФСС; новая версия 1С с другой суммой снимает
  // галочки; тот же больничный во втором реестре не отмечается; снятый в 1С реестр ничего не вычитает.
  it('реестр ФСС: приём, копия с галочкой, остаток, «К выплате», подтверждение 1С, новая версия, снятие', async () => {
    const G_FSS = 'fa000000-0000-4000-8000-000000000000';
    const G_FSS2 = 'fb000000-0000-4000-8000-000000000000';
    const DOC = 'Больничный лист 0000-000400 от 02.10.2026';
    const day = (tag: string, d: number) => `<${tag}><Год>2026</Год><Мес>10</Мес><День>${d}</День></${tag}>`;
    const fssXml = (input: { guid: string; number: string; version: number; extraRoot?: string; ivanovNet?: string }) => `<?xml version="1.0" encoding="UTF-8"?>
<зп_документы_31><имя>РеестрПрямыхВыплатФСС_из_ЗУП_Предст_31_В_ЗУП_УПР</имя><версия>1.0</версия>
<имя_док>Выгрузить_в_уб_ПрямыхВыплатФСС</имя_док><организация_инн>${INN_SU10}</организация_инн><организация_имя>ООО "СУ-10"</организация_имя>
<Док_Гуид>${input.guid}</Док_Гуид><Док_Номер>${input.number}</Док_Номер><Док_Версия>${input.version}</Док_Версия>
${day('Док_Дата', 30)}${day('ПериодРегистрации', 1)}${input.extraRoot ?? ''}<РеестрыФСС>
<РеестрФСС><ФизЛицо><наименование>Иванов Иван Иванович</наименование><ID_FOT>1</ID_FOT></ФизЛицо>
<БольничныйЛист>${DOC}</БольничныйЛист><НомерЛисткаНетрудоспособности>910000000001</НомерЛисткаНетрудоспособности>
<Дней_ФСС>6</Дней_ФСС><Сумма_Всего_ФСС>8910,6</Сумма_Всего_ФСС><Сумма_НДФЛ_ФСС>1158</Сумма_НДФЛ_ФСС>
<Сумма_Всего_БезНДФЛ_ФСС>${input.ivanovNet ?? '7752,6'}</Сумма_Всего_БезНДФЛ_ФСС>${day('ДатаНачалаОплаты', 2)}${day('ДатаОкончанияОплаты', 7)}</РеестрФСС>
<РеестрФСС><ФизЛицо><наименование>Неизвестный Никто</наименование></ФизЛицо><Дней_ФСС>3</Дней_ФСС>
<Сумма_Всего_ФСС>1000</Сумма_Всего_ФСС><Сумма_НДФЛ_ФСС>130</Сумма_НДФЛ_ФСС><Сумма_Всего_БезНДФЛ_ФСС>870</Сумма_Всего_БезНДФЛ_ФСС></РеестрФСС>
</РеестрыФСС></зп_документы_31>`;
    const fssPost = (body: string) => applyFssApi({ xml: body, keyId: null, dryRun: false });
    const part = (amount: string, reflect: boolean, cents = Math.round(Number(amount) * 100)): IFssLineFields => ({
      values: { dateFrom: '2026-10-03', dateTo: '2026-10-04', days: 2, grossCents: 297020, ndflCents: 38600, amountCents: cents },
      reflect, reflectMonth: '2026-10-01',
    });
    const ivanov = async (gate = false) => (await byId({ employeeIds: [1] }, gate)).get(1)!;

    // «Сумма» 130 000 (после «Премий» 69 000 предыдущего теста остаток 10 000).
    calcState.byEmployee.set(1, closedCalc('130000.00'));
    const base = await ivanov();
    expect(base).toMatchObject({ ready: true, counted_fss: [] });
    const BASE = base.remainder!;
    const LESS = ((Math.round(Number(BASE) * 100) - 258420) / 100).toFixed(2);

    // Приём из 1С: строки без галочек — остаток и хеш строки для 1С прежние.
    expect(await fssPost(fssXml({ guid: G_FSS, number: '000000072', version: 1 }))).toMatchObject({
      action: 'new', lines: 2, lines_matched: 1, lines_unmatched: 1, total: '8622.60',
    });
    expect(await ivanov()).toMatchObject({ remainder: BASE, content_hash: base.content_hash, counted_fss: [] });
    const [registry] = await listFssRegistries(['2026-10']);
    expect(registry).toMatchObject({ registry_number: '000000072', lines: 2, unmatched_lines: 1, amount: '8622.60', reflected_amount: '0.00' });
    const opened = (await getFssRegistry(registry.id))!;
    const root = opened.lines_list.find(line => line.employee_id === 1)!;
    expect(root).toMatchObject({ line_kind: '1c', amount: '7752.60', source_amount: '7752.60', reflect_in_salary: false, counted: false });

    // Копия на 2 дня из 6 с галочкой: «ФСС в ЗП» 2 584,20 — остаток меньше на неё; повтор после обрыва — та же копия.
    const op = randomUUID();
    const copy = await copyFssLine({
      registryId: registry.id, fromLineId: root.id, operationId: op, expectedRevision: opened.revision, fields: part('2584.20', true), userId: USER,
    });
    expect(copy).toMatchObject({ action: 'edited', revision: opened.revision + 1 });
    expect(await copyFssLine({
      registryId: registry.id, fromLineId: root.id, operationId: op, expectedRevision: opened.revision, fields: part('2584.20', true), userId: USER,
    })).toEqual({ action: 'unchanged', revision: copy.revision, changes: [], line_id: copy.line_id });
    const withFss = await ivanov();
    expect(withFss).toMatchObject({ ready: true, remainder: LESS });
    expect(withFss.counted_fss).toEqual([{
      registry_guid: G_FSS, registry_number: '000000072', registry_date: '2026-10-30', line_id: copy.line_id, amount: '2584.20',
    }]);
    expect(await listEmployeeFssSalary(1, '2026-10')).toEqual([expect.objectContaining({ days: 2, amount: '2584.20' })]);

    // Лимит группы при копии копии и другом месяце: 2 584,20 + 5 168,41 > 7 752,60; ровно 5 168,40 — можно (без галочки).
    await expect(copyFssLine({
      registryId: registry.id, fromLineId: copy.line_id, operationId: randomUUID(), expectedRevision: copy.revision,
      fields: { ...part('5168.41', true), reflectMonth: '2026-11-01' }, userId: USER,
    })).rejects.toThrow(/больше, чем «к выплате» по 1С 7752,60/);
    // Чужая ревизия — 409; строку 1С удалить нельзя.
    await expect(editFssLine({
      registryId: registry.id, lineId: root.id, expectedRevision: opened.revision, fields: part('1.00', false), userId: USER,
    })).rejects.toMatchObject({ status: 409 });
    await expect(deleteFssCopy({ registryId: registry.id, lineId: root.id, expectedRevision: copy.revision, userId: USER }))
      .rejects.toMatchObject({ status: 400 });

    // «К выплате» хранит ФСС: сняли галочку — отметка не действует, вернули — снова действует.
    expect((await approveRemainders('2026-10', [{ employee_id: 1, remainder: LESS }], USER)).accepted)
      .toEqual([expect.objectContaining({ employee_id: 1, amount: LESS, net: '130000.00', fss: '2584.20' })]);
    expect(await ivanov(true)).toMatchObject({ ready: true, remainder: LESS });
    const untick = await editFssLine({
      registryId: registry.id, lineId: copy.line_id, expectedRevision: copy.revision, fields: part('2584.20', false), userId: USER,
    });
    expect(untick).toMatchObject({ action: 'edited', changes: ['не отражать в ЗП'] });
    expect(await ivanov(true)).toMatchObject({ ready: false, reasons: ['not_approved'] });
    const retick = await editFssLine({
      registryId: registry.id, lineId: copy.line_id, expectedRevision: untick.revision, fields: part('2584.20', true), userId: USER,
    });
    const gated = await ivanov(true);
    expect(gated).toMatchObject({ ready: true, remainder: LESS, export_state: 'ready' });

    // Тот же больничный во втором реестре отметить нельзя.
    await fssPost(fssXml({ guid: G_FSS2, number: '000000075', version: 1 }));
    const second = (await getFssRegistry((await listFssRegistries(['2026-10'])).find(item => item.guid === G_FSS2)!.id))!;
    const secondRoot = second.lines_list.find(line => line.employee_id === 1)!;
    await expect(editFssLine({
      registryId: second.id, lineId: secondRoot.id, expectedRevision: second.revision,
      fields: { ...part('7752.60', true), values: { ...part('7752.60', true).values, dateFrom: '2026-10-02', dateTo: '2026-10-07', days: 6 } },
      userId: USER,
    })).rejects.toThrow(/уже отражён в зарплате в реестре № 000000072 от 30\.10\.2026/);

    // 1С взяла остаток — подтверждение хранит ФСС.
    expect((await ackRemainders({
      month: '2026-10', docGuid: 'fc000000-0000-4000-8000-000000000000', documentRef: 'ПР-90',
      rows: [{ employee_id: 1, remainder: LESS, content_hash: gated.content_hash }], keyId: null,
    })).accepted).toHaveLength(1);
    expect(await sql(`SELECT fss::text AS fss FROM payroll_remainder_exports WHERE employee_id = 1 AND doc_guid = $1`,
      ['fc000000-0000-4000-8000-000000000000'])).toEqual([{ fss: '2584.20' }]);

    // Новая версия 1С: сумма Иванова другая — значения 1С, галочки строки и копии сняты, ⚠; остаток прежний — changed.
    const replaced = await fssPost(fssXml({ guid: G_FSS, number: '000000072', version: 2, ivanovNet: '7752,7' }));
    expect(replaced).toMatchObject({ action: 'replace', warnings: [expect.stringMatching(/суммы.*галочки .* сняты/)] });
    expect(await ivanov()).toMatchObject({ remainder: BASE, counted_fss: [] });
    expect(await ivanov(true)).toMatchObject({ export_state: 'changed' });
    const afterReplace = (await getFssRegistry(registry.id))!;
    expect(afterReplace.warnings).toEqual(replaced.warnings);
    expect(afterReplace.lines_list.find(line => line.id === copy.line_id)).toMatchObject({ reflect_in_salary: false, orphan: false });

    // Отметили снова, потом 1С сняла реестр (пометка удаления): вычета нет, опоздавшая версия 2 — stale.
    const current = (await getFssRegistry(registry.id))!;
    await editFssLine({
      registryId: registry.id, lineId: copy.line_id, expectedRevision: current.revision, fields: part('2584.20', true), userId: USER,
    });
    expect((await ivanov()).remainder).toBe(LESS);
    expect(await fssPost(fssXml({ guid: G_FSS, number: '000000072', version: 3, extraRoot: '<Док_ПометкаУдаления>true</Док_ПометкаУдаления>' })))
      .toMatchObject({ action: 'cancelled', found: true });
    expect(await ivanov()).toMatchObject({ remainder: BASE, counted_fss: [] });
    expect((await fssPost(fssXml({ guid: G_FSS, number: '000000072', version: 2, ivanovNet: '7752,7' }))).action).toBe('stale');
    await expect(editFssLine({
      registryId: registry.id, lineId: copy.line_id, expectedRevision: current.revision + 2, fields: part('2584.20', false), userId: USER,
    })).rejects.toThrow(/снят в 1С/);
    void retick;
  });
  it('удержания 1С (413), ноябрь: снимок, повтор и версии, подключение, «нет снимка», ненайденные, дубль ФОТ, «К выплате» → ACK → «Премия» → paid', async () => {
    const NOV = '2026-11';
    const ID_ALL_8 = '8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e';
    await sql('INSERT INTO employee_hr_profiles (employee_id, passdesk_id_all) VALUES (8, $1) ON CONFLICT (employee_id) DO UPDATE SET passdesk_id_all = $1', [ID_ALL_8]);
    type Row = { employee: { employee_id?: number; id_all?: string; full_name?: string }; kind: string; source: string; amount: string };
    const snapshot = (inn: string, month: string, version: number, rows: Row[]) => {
      const parsed = parseDeductionSnapshot({ organization_inn: inn, month, version, rows });
      expect(parsed.errors).toEqual([]);
      return parsed.snapshot!;
    };
    const send = (inn: string, month: string, version: number, rows: Row[], dryRun = false) => applyDeductionsSnapshot({
      snapshot: snapshot(inn, month, version, rows), keyId: null, dryRun, bodySha256: null,
    });
    const nov = async (ids: number[], gate = false) => {
      const page = await listPayrollRemainder(filters({ month: NOV, employeeIds: ids }), { requireApproval: gate });
      return { rows: new Map(page.rows.map(row => [row.employee_id, row])), diagnostics: page.diagnostics };
    };
    const ivanov = async (gate = false) => (await nov([1], gate)).rows.get(1)!;
    const LOAN: Row = { employee: { employee_id: 1, full_name: 'Иванов Иван Иванович' }, kind: 'loan_repayment', source: 'salary', amount: '30000.00' };

    // Ноябрь: «Сумма» 100 000, аванс 40 000; снимков удержаний ещё нет — остаток 60 000, хеш без удержаний.
    calcState.byEmployee.set(1, closedCalc('100000.00'));
    calcState.byEmployee.set(8, closedCalc('100000.00'));
    await post(xml(xmlDoc({ guid: 'a1a1a1a1-0000-4000-8000-000000000011', version: 1, number: 'АВ-11', method: 'Аванс', month: 11, lines: [
      { name: 'Иванов Иван Иванович', amount: '40000.00', idFot: 1 },
      { name: 'Кузнецов Кузьма', amount: '40000.00', idFot: 8 },
    ] })));
    const before = await ivanov();
    expect(before).toMatchObject({ ready: true, remainder: '60000.00', reasons: [], counted_deductions: [] });
    // «К выплате» до прихода удержаний — 60 000.
    await approveRemainders(NOV, [{ employee_id: 1, remainder: '60000.00' }], USER);
    expect(await ivanov(true)).toMatchObject({ ready: true, remainder: '60000.00' });

    // Сентябрь (до учёта): только хранится, организацию не подключает — ноябрь без изменений.
    const sep = await send(INN_SU10, '2026-09', 1, [{ ...LOAN, amount: '5000.00' }]);
    expect(sep).toMatchObject({ action: 'new', counted_total: '0.00', lines: [{ employee_id: 1, counted: false, skip_reason: 'before_counted_from' }] });
    expect(await ivanov()).toMatchObject({ remainder: '60000.00', reasons: [], content_hash: before.content_hash });

    // dry_run ноября: ответ как у приёма, в БД ничего; остаток прежний.
    const dry = await send(INN_SU10, NOV, 1, [LOAN], true);
    expect(dry).toMatchObject({ action: 'new', counted_total: '30000.00', lines: [{ employee_id: 1, counted: true, skip_reason: null }] });
    expect(await sql(`SELECT count(*)::int AS n FROM payroll_1c_deduction_snapshots WHERE month = '2026-11-01'`)).toEqual([{ n: 0 }]);
    expect((await ivanov()).remainder).toBe('60000.00');

    // Снимок ноября: займ Иванова учтён; Петров (с 16.10 — СМ) в снимке СУ-10 — чужая организация; строка с чужим кодом
    // физлица не найдена, но по ФИО похожа на Кузнецова — его остаток не отдаётся.
    const v1Rows: Row[] = [
      LOAN,
      { employee: { employee_id: 2, full_name: 'Петров Пётр Петрович' }, kind: 'writ_deduction', source: 'salary', amount: '1000.00' },
      { employee: { id_all: 'dead0000-0000-4000-8000-000000000000', full_name: 'Кузнецов Кузьма' }, kind: 'third_party', source: 'salary', amount: '2000.00' },
    ];
    const v1 = await send(INN_SU10, NOV, 1, v1Rows);
    expect(v1).toMatchObject({
      action: 'new', rows: 3, total: '33000.00', counted_total: '30000.00',
      unmatched: [expect.objectContaining({ index: 2, reason: 'not_found' })],
      lines: [
        { employee_id: 1, counted: true, skip_reason: null },
        { employee_id: 2, counted: false, skip_reason: 'organization_mismatch' },
        { employee_id: null, counted: false, skip_reason: 'unmatched' },
      ],
    });
    const after = await nov([1, 2, 8]);
    expect(after.rows.get(1)).toMatchObject({
      ready: true, remainder: '30000.00', reasons: [],
      counted_deductions: [{ organization_inn: INN_SU10, kind: 'loan_repayment', source: 'salary', amount: '30000.00', line_id: expect.any(Number) }],
    });
    expect(after.rows.get(1)!.content_hash).not.toBe(before.content_hash);
    expect(after.diagnostics.get(1)).toMatchObject({ net: '100000.00', paid: '40000.00', fss: '0.00', deductions_1c: '30000.00' });
    expect(after.rows.get(2)!.reasons).toContain('unmatched_deduction');
    expect(after.rows.get(8)).toMatchObject({ ready: false, remainder: null });
    expect(after.rows.get(8)!.reasons).toContain('unmatched_deduction');
    // Отметка «К выплате» на 60 000 сделана без удержания — ворота её не пропускают.
    expect(await ivanov(true)).toMatchObject({ ready: false, reasons: ['not_approved'] });

    // Повтор того же тела — unchanged; тот же номер с другим содержимым — 409; перестановка строк — не конфликт.
    expect((await send(INN_SU10, NOV, 1, v1Rows)).action).toBe('unchanged');
    expect((await send(INN_SU10, NOV, 1, [...v1Rows].reverse())).action).toBe('unchanged');
    await expect(send(INN_SU10, NOV, 1, [{ ...LOAN, amount: '30000.01' }])).rejects.toMatchObject({ status: 409, code: 'revision_conflict' });
    // Одновременный приём той же пары — 409 busy (повторить позже).
    const holder = await raw!.connect();
    try {
      await holder.query('SELECT pg_advisory_lock(hashtext($1))', [`deductions_1c:${INN_SU10}:${NOV}`]);
      await expect(send(INN_SU10, NOV, 2, [LOAN])).rejects.toMatchObject({ status: 409, code: 'busy' });
      await holder.query('SELECT pg_advisory_unlock(hashtext($1))', [`deductions_1c:${INN_SU10}:${NOV}`]);
    } finally {
      holder.release();
    }

    // Версия 2: Кузнецов найден по коду физлица — учтён; Петрова нет. Остаток Кузнецова 60 000 − 2 000.
    const v2Rows: Row[] = [LOAN, { employee: { id_all: ID_ALL_8, full_name: 'Кузнецов Кузьма' }, kind: 'third_party', source: 'salary', amount: '2000.00' }];
    expect(await send(INN_SU10, NOV, 2, v2Rows)).toMatchObject({ action: 'replaced', counted_total: '32000.00', unmatched: [] });
    const v2 = await nov([1, 2, 8]);
    expect(v2.rows.get(8)).toMatchObject({ ready: true, remainder: '58000.00', reasons: [] });
    expect(v2.rows.get(2)!.reasons).not.toContain('unmatched_deduction');
    // Опоздавшая версия 1 после версии 2 — stale, свежие данные не затёрты.
    expect(await send(INN_SU10, NOV, 1, v1Rows)).toMatchObject({ action: 'stale', stored_version: 2 });
    expect((await ivanov()).remainder).toBe('30000.00');

    // Подключённая СУ-10 без снимка декабря — «нет снимка»; пустой снимок — удержаний нет, препятствий нет.
    expect((await loadDeductions1c([1], ['2026-12'])).get(1)).toMatchObject({ counted: null, issues: ['pending'] });
    expect(await send(INN_SU10, '2026-12', 1, [])).toMatchObject({ action: 'new', rows: 0, total: '0.00' });
    expect((await loadDeductions1c([1], ['2026-12'])).has(1)).toBe(false);
    // СМ не подключена (снимков с ноября нет) — у Петрова «нет снимка» не возникает.
    expect((await loadDeductions1c([2], [NOV])).get(2)?.issues ?? []).toEqual([]);

    // Дубль: тот же вид вручную в «Удержаниях» ФОТ за ноябрь — остаток не отдаётся, пока не удалят.
    const [manual] = await sql(`INSERT INTO staff_deductions (employee_id, month, kind_id, amount) VALUES (1, '2026-11-01', 1, 30000) RETURNING id`);
    expect(await send(INN_SU10, NOV, 2, v2Rows)).toMatchObject({
      action: 'unchanged', fot_duplicates: [{ employee_id: 1, full_name: 'Иванов Иван Иванович', kind: 'loan_repayment' }],
    });
    expect(await ivanov()).toMatchObject({ ready: false, remainder: null });
    expect((await ivanov()).reasons).toContain('deduction_duplicate');
    await sql('UPDATE staff_deductions SET deleted_at = now() WHERE id = $1', [manual.id]);
    // Плановое удержание того же вида на ноябрь — тоже дубль.
    const [planned] = await sql(`INSERT INTO payroll_planned_deductions (employee_id, kind_id, amount, month_from, month_to)
                                 VALUES (1, 1, 20000, '2026-11-01', '2027-02-01') RETURNING id`);
    expect((await ivanov()).reasons).toContain('deduction_duplicate');
    await sql('UPDATE payroll_planned_deductions SET deleted_at = now() WHERE id = $1', [planned.id]);
    // Другой вид ФОТ (спецодежда) — не дубль.
    await sql(`INSERT INTO staff_deductions (employee_id, month, kind_id, amount) VALUES (1, '2026-11-01', 5, 500)`);
    expect(await ivanov()).toMatchObject({ ready: true, remainder: '30000.00', reasons: [] });

    // Документ «прочее» — неизвестно, есть ли начисление в «Сумме»: остаток Иванова не отдаётся.
    const otherRows: Row[] = [...v2Rows, { ...LOAN, kind: 'bank_fees', source: 'other', amount: '150.00' }];
    expect(await send(INN_SU10, NOV, 3, otherRows)).toMatchObject({
      action: 'replaced', lines: expect.arrayContaining([expect.objectContaining({ kind: 'bank_fees', counted: false, skip_reason: 'unknown_source' })]),
    });
    expect((await ivanov()).reasons).toContain('deduction_unknown_source');
    // Отпуск — уже в выплате отпуска: не вычитается и не блокирует.
    expect(await send(INN_SU10, NOV, 4, [...v2Rows, { ...LOAN, kind: 'writ_deduction', source: 'vacation', amount: '700.00' }]))
      .toMatchObject({ action: 'replaced', counted_total: '32000.00' });
    const ready = await ivanov();
    expect(ready).toMatchObject({ ready: true, remainder: '30000.00', reasons: [] });
    // Больничный — как отпуск (dry_run: без записи).
    expect(await send(INN_SU10, NOV, 5, [...v2Rows, { ...LOAN, kind: 'writ_deduction', source: 'sick_leave', amount: '700.00' }], true))
      .toMatchObject({ counted_total: '32000.00', lines: expect.arrayContaining([expect.objectContaining({ source: 'sick_leave', counted: false, skip_reason: 'already_in_payout' })]) });
    // Месяц по ГПХ — удержание не вычитается (снимок v4: займ 30 000 и отпуск 700).
    const gph = (await loadDeductions1c([1], [NOV], { gph: new Map([[1, [NOV]]]) })).get(1)!;
    expect(gph).toMatchObject({ counted: '0.00', source: '30700.00', issues: [] });
    expect(gph.lines.map(line => line.skip_reason)).toEqual(['gph', 'gph']);
    // Назначение исправили задним числом (Иванов в ноябре — СМ): строки СУ-10 сразу чужие и блокируют; вернули — учтены.
    await sql(`UPDATE employee_assignments SET org_department_id = $1 WHERE employee_id = 1`, [D2]);
    const moved = (await loadDeductions1c([1], [NOV])).get(1)!;
    expect(moved).toMatchObject({ counted: '0.00', issues: ['unmatched'] });
    expect(moved.lines.map(line => line.skip_reason)).toEqual(['organization_mismatch', 'organization_mismatch']);
    await sql(`UPDATE employee_assignments SET org_department_id = $1 WHERE employee_id = 1`, [D1]);
    expect((await loadDeductions1c([1], [NOV])).get(1)).toMatchObject({ counted: '30000.00', issues: [] });

    // «К выплате» с удержанием: отметка хранит удержание (проверка таблицы 413 проходит), ворота пропускают.
    expect((await approveRemainders(NOV, [{ employee_id: 1, remainder: '30000.00' }], USER)).accepted)
      .toEqual([expect.objectContaining({ employee_id: 1, amount: '30000.00', net: '100000.00', paid: '40000.00', deductions_1c: '30000.00' })]);
    const sent = await ivanov(true);
    expect(sent).toMatchObject({ ready: true, remainder: '30000.00', export_state: 'ready' });
    // 1С взяла (ведомость «Премии» записана, не проведена) — exported, подтверждение хранит удержание.
    const G_BONUS = 'b0b0b0b0-0000-4000-8000-000000000011';
    expect((await ackRemainders({
      month: NOV, docGuid: G_BONUS, documentRef: 'ПР-11', rows: [{ employee_id: 1, remainder: '30000.00', content_hash: sent.content_hash }], keyId: null,
    })).accepted).toHaveLength(1);
    expect(await sql(`SELECT deductions_1c::text AS d, remainder::text AS r FROM payroll_remainder_exports WHERE doc_guid = $1`, [G_BONUS]))
      .toEqual([{ d: '30000.00', r: '30000.00' }]);
    expect(await ivanov(true)).toMatchObject({ export_state: 'exported' });

    // «Премия» проведена, 1С удержала из неё третьему лицу 5 000 — новый снимок с source bonus: между снимком и ведомостью
    // changed ожидаем (ведомость не исправлять).
    await send(INN_SU10, NOV, 5, [...v2Rows, { ...LOAN, kind: 'third_party', source: 'bonus', amount: '5000.00' }]);
    expect(await ivanov()).toMatchObject({ remainder: '25000.00' });
    expect(await ivanov(true)).toMatchObject({ export_state: 'changed' });
    // Ведомость «Премии» на 25 000 пришла — остаток 0,00, paid; новой суммы к выплате нет.
    await post(xml(xmlDoc({ guid: G_BONUS, version: 1, number: 'ПР-11', method: 'Премии', day: 28, month: 11, lines: [
      { name: 'Иванов Иван Иванович', amount: '25000.00', idFot: 1 },
    ] })));
    const paid = await ivanov(true);
    expect(paid).toMatchObject({ remainder: '0.00', export_state: 'paid' });
    expect(paid.counted_deductions.map(line => [line.source, line.amount])).toEqual([['salary', '30000.00'], ['bonus', '5000.00']]);
    // Октябрь без изменений: удержания там не учитываются.
    expect((await byId({ employeeIds: [1] })).get(1)!.counted_deductions).toEqual([]);
  });

  it('«Блокировка премии» (420): блок перебивает «К выплате», отметка — отказ, взятое до блока 1С проводит, ACK на A после B — без суммы', async () => {
    const G_BLK = 'abababab-abab-4bab-8bab-abababababab';
    const KEY = 'e1000000-0000-4000-8000-000000000000';
    await sql('INSERT INTO data_api_keys (id) VALUES ($1)', [KEY]);
    // Таблица «Справочника» показывает должность.
    await sql('CREATE TABLE positions (id uuid PRIMARY KEY, name text)');
    await sql('ALTER TABLE employees ADD COLUMN position_id uuid');
    await sql(`INSERT INTO employees (id, full_name, last_name, first_name, employment_status, org_department_id, hire_date)
               VALUES (11, 'Блокова Анна', 'Блокова', 'Анна', 'active', $1, '2025-01-01')`, [D1]);
    await sql(`INSERT INTO employee_assignments VALUES (11, $1, '2025-01-01', NULL)`, [D1]);
    calcState.byEmployee.set(11, closedCalc('60000.00'));
    const audit = async () => undefined;
    const gated = async () => (await byId({ employeeIds: [11] }, true)).get(11)!;
    const ack = (rows: Array<{ employee_id: number; remainder: string; content_hash: string }>) => ackRemainders({
      month: '2026-10', docGuid: G_BLK, documentRef: 'ПР-90', rows, keyId: KEY,
    });
    const strip = (page: Awaited<ReturnType<typeof listPayrollRemainder>>) => page.rows;
    const gatedBefore = strip(await listPayrollRemainder(filters(), { requireApproval: true }));
    const plainBefore = strip(await listPayrollRemainder(filters(), NO_GATE));

    // Блок из «Расчётов» на месяц: 1С видит payment_blocked (а не not_approved), экран без ворот — 60 000.
    expect(await blockRemainderMonth('2026-10', [11, 11, 999], 'до проверки', USER, audit)).toEqual({ blocked: [11], skipped: [999] });
    expect(await blockRemainderMonth('2026-10', [11], 'второй раз', USER, audit)).toEqual({ blocked: [], skipped: [11] });
    expect(await gated()).toMatchObject({ ready: false, reasons: ['payment_blocked'], remainder: null, export_state: 'not_ready' });
    expect((await byId({ employeeIds: [11] })).get(11)).toMatchObject({ ready: true, remainder: '60000.00' });
    // Прочие строки для 1С и весь экран без ворот — те же, что до блока.
    const gatedAfter = strip(await listPayrollRemainder(filters(), { requireApproval: true }));
    expect(gatedAfter.filter(item => item.employee_id !== 11)).toEqual(gatedBefore.filter(item => item.employee_id !== 11));
    expect(strip(await listPayrollRemainder(filters(), NO_GATE))).toEqual(plainBefore);
    const [monthBlock] = await listMonthRemainderBlocks('2026-10');
    expect(monthBlock).toMatchObject({ employee_id: 11, month_from: '2026-10', month_to: '2026-10', comment: 'до проверки' });
    expect(await findRemainderBlock(11, '2026-10')).toEqual({ month_from: '2026-10', month_to: '2026-10', comment: 'до проверки' });
    expect(await findRemainderBlock(11, '2026-11')).toBeNull();
    expect((await listRemainderBlocks()).find(item => item.employee_id === 11)).toMatchObject({
      full_name: 'Блокова Анна', date_from: '2026-10-01', date_to: '2026-10-31', created_by_name: 'Бухгалтер Ведомостей',
    });

    // «К выплате» заблокированному — отказ blocked, отметки нет; блок снят — отметка ставится, 1С видит остаток.
    expect(await approveRemainders('2026-10', [{ employee_id: 11, remainder: '60000.00' }], USER)).toEqual({
      accepted: [], rejected: [{ employee_id: 11, reasons: ['blocked'], remainder: null }],
    });
    expect((await listRemainderApprovals('2026-10')).some(item => item.employee_id === 11)).toBe(false);
    expect(await deleteRemainderBlock(monthBlock.id, audit)).toMatchObject({ employee_id: 11 });
    expect((await approveRemainders('2026-10', [{ employee_id: 11, remainder: '60000.00' }], USER)).accepted).toHaveLength(1);
    const sent = await gated();
    expect(sent).toMatchObject({ ready: true, remainder: '60000.00', export_state: 'ready' });

    // Бессрочный блок с октября: пересечение — overlap, повтор того же — та же строка.
    const added = await addRemainderBlock(11, { date_from: '2026-10-01', date_to: null, comment: 'до решения' }, USER, audit);
    expect(added).toMatchObject({ created: true, row: { date_to: null, comment: 'до решения' } });
    const again = await addRemainderBlock(11, { date_from: '2026-10-01', date_to: null, comment: 'до решения' }, USER, audit);
    expect(again).toMatchObject({ created: false });
    expect(await addRemainderBlock(11, { date_from: '2026-12-01', date_to: '2026-12-31', comment: 'другой' }, USER, audit)).toBe('overlap');
    expect(await addRemainderBlock(999, { date_from: '2026-12-01', date_to: null, comment: 'нет такого' }, USER, audit)).toBe('no_employee');
    const blockId = typeof added === 'object' ? added.row.id : 0;
    const shut = await gated();
    expect(shut).toMatchObject({ ready: false, reasons: ['payment_blocked'], remainder: null, export_state: 'not_ready' });
    expect(shut.content_hash).not.toBe(sent.content_hash);

    // 1С взяла A до блока (тот же хеш и остаток) — подтверждение принимается по строке без блока; контрольный GET —
    // exported с той же ведомостью и остатком A.
    const taken = await ack([{ employee_id: 11, remainder: '60000.00', content_hash: sent.content_hash }]);
    expect(taken.accepted).toEqual([expect.objectContaining({ employee_id: 11, remainder: '60000.00' })]);
    expect(await sql(`SELECT remainder::text AS r, content_hash FROM payroll_remainder_exports WHERE doc_guid = $1`, [G_BLK]))
      .toEqual([{ r: '60000.00', content_hash: sent.content_hash }]);
    expect(await gated()).toMatchObject({
      ready: true, remainder: '60000.00', content_hash: sent.content_hash, export_state: 'exported',
      last_export: expect.objectContaining({ doc_guid: G_BLK, remainder: '60000.00' }),
    });
    // Хеш заблокированной строки подтверждением не считается.
    expect((await ack([{ employee_id: 11, remainder: '60000.00', content_hash: shut.content_hash }])).rejected)
      .toEqual([expect.objectContaining({ code: 'changed', remainder: '60000.00', export_state: 'exported' })]);

    // Суммы стали B, бухгалтер снял блок, отправил B «К выплате» и снова заблокировал; пришёл ACK на A — отказ без B.
    calcState.byEmployee.set(11, closedCalc('70000.00'));
    expect(await gated()).toMatchObject({ reasons: ['payment_blocked'], remainder: null, export_state: 'changed' });
    await deleteRemainderBlock(blockId, audit);
    expect((await approveRemainders('2026-10', [{ employee_id: 11, remainder: '70000.00' }], USER)).accepted).toHaveLength(1);
    expect(await blockRemainderMonth('2026-10', [11], 'снова', USER, audit)).toEqual({ blocked: [11], skipped: [] });
    const rejected = await ack([{ employee_id: 11, remainder: '60000.00', content_hash: sent.content_hash }]);
    expect(rejected).toEqual({ accepted: [], rejected: [{
      employee_id: 11, code: 'changed', remainder: null, reasons: ['payment_blocked'], content_hash: expect.any(String), export_state: 'changed',
    }] });
    expect(JSON.stringify(rejected)).not.toContain('70000');
    expect(await sql(`SELECT remainder::text AS r FROM payroll_remainder_exports WHERE doc_guid = $1`, [G_BLK])).toEqual([{ r: '60000.00' }]);

    // Блок месяца правится: «по» — сентябрь, октябрь свободен — 1С снова видит B (отметка действует), ведомость A надо
    // исправить (changed).
    const [current] = await listMonthRemainderBlocks('2026-10', [11]);
    expect(await updateRemainderBlock(current.id, { date_from: '2026-09-01', date_to: '2026-09-30', comment: 'снова' }, audit))
      .toMatchObject({ changed: true, after: { date_from: '2026-09-01', date_to: '2026-09-30' } });
    expect(await gated()).toMatchObject({ ready: true, remainder: '70000.00', export_state: 'changed' });

    // Ведомость «Премии» A пришла, блок на октябрь — доплата 10 000 к выплате 1С не отдаётся; экран — 10 000.
    await blockRemainderMonth('2026-10', [11], 'после выплаты', USER, audit);
    await post(xml(xmlDoc({ guid: G_BLK, version: 1, number: 'ПР-90', method: 'Премии', day: 31, lines: [
      { name: 'Блокова Анна', amount: '60000.00', idFot: 11 },
    ] })));
    await approveRemainders('2026-10', [{ employee_id: 11, remainder: '10000.00' }], USER);
    expect(await gated()).toMatchObject({ ready: false, reasons: ['payment_blocked'], remainder: null, export_state: 'changed' });
    expect((await byId({ employeeIds: [11] })).get(11)).toMatchObject({ ready: true, remainder: '10000.00' });
    // Снят — 0,00 и минус блок и так не трогает; доплата отправлена заново — ready.
    const [last] = await listMonthRemainderBlocks('2026-10', [11]);
    await deleteRemainderBlock(last.id, audit);
    expect((await approveRemainders('2026-10', [{ employee_id: 11, remainder: '10000.00' }], USER)).accepted).toHaveLength(1);
    expect(await gated()).toMatchObject({ ready: true, remainder: '10000.00', export_state: 'ready' });
  });

  it('удержания 1С по одному сотруднику (423): только его строки, версии в обе стороны, опоздавший снимок, ID_FOT ↔ код физлица, нет снимка', async () => {
    const JAN = '2027-01';
    const ID_ALL_8 = '8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e';
    await sql('INSERT INTO employee_hr_profiles (employee_id, passdesk_id_all) VALUES (8, $1) ON CONFLICT (employee_id) DO UPDATE SET passdesk_id_all = $1', [ID_ALL_8]);
    type Person = { employee_id?: number; id_all?: string; full_name?: string };
    type Line = { kind: string; source: string; amount: string };
    const snap = (version: number, list: Array<Line & { employee: Person }>) => {
      const parsed = parseDeductionSnapshot({ organization_inn: INN_SU10, month: JAN, version, rows: list });
      expect(parsed.errors).toEqual([]);
      return applyDeductionsSnapshot({ snapshot: parsed.snapshot!, keyId: null, dryRun: false, bodySha256: null });
    };
    const one = (version: number, employee: Person, list: Line[], dryRun = false) => {
      const parsed = parseDeductionEmployeeMessage({ organization_inn: INN_SU10, month: JAN, version, employee, rows: list });
      expect(parsed.errors).toEqual([]);
      return applyDeductionsEmployee({ message: parsed.message!, keyId: null, dryRun, bodySha256: null });
    };
    const jan = async (ids: number[], gate = false) => new Map(
      (await listPayrollRemainder(filters({ month: JAN, employeeIds: ids }), { requireApproval: gate })).rows.map(row => [row.employee_id, row]),
    );
    const lineCount = async () => (await sql(`SELECT count(*)::int AS n FROM payroll_1c_deduction_lines l
      JOIN payroll_1c_deduction_snapshots s ON s.id = l.snapshot_id WHERE s.month = '2027-01-01'`))[0].n as number;
    const IVANOV: Person = { employee_id: 1, full_name: 'Иванов Иван Иванович' };
    const KUZ: Person = { employee_id: 8, full_name: 'Кузнецов Кузьма' };
    const LOAN = (amount: string): Line => ({ kind: 'loan_repayment', source: 'salary', amount });
    const WRIT = (amount: string): Line => ({ kind: 'writ_deduction', source: 'bonus', amount });
    const THIRD = (amount: string): Line => ({ kind: 'third_party', source: 'salary', amount });

    // Снимка января нет — сообщение по сотруднику не принимается (1С держит в очереди) и месяц не подключает.
    await expect(one(1, IVANOV, [LOAN('30000.00')])).rejects.toMatchObject({ status: 409, code: 'snapshot_required', retryable: true });
    expect(await sql(`SELECT count(*)::int AS n FROM payroll_1c_deduction_snapshots WHERE month = '2027-01-01'`)).toEqual([{ n: 0 }]);

    // Снимок v10: у Иванова займ 30 000 и исп. лист 5 000 из «Премии», у Кузнецова третье лицо 2 000.
    expect(await snap(10, [{ employee: IVANOV, ...LOAN('30000.00') }, { employee: IVANOV, ...WRIT('5000.00') }, { employee: KUZ, ...THIRD('2000.00') }]))
      .toMatchObject({ action: 'new', counted_total: '37000.00', kept_newer: [] });
    const before = await jan([1, 8]);
    expect(before.get(1)).toMatchObject({ ready: true, remainder: '85000.00' });
    expect(before.get(8)).toMatchObject({ ready: true, remainder: '98000.00' });
    // «К выплате» Иванову на 85 000, 1С взяла.
    await approveRemainders(JAN, [{ employee_id: 1, remainder: '85000.00' }], USER);
    const sent = (await jan([1], true)).get(1)!;
    expect(sent).toMatchObject({ ready: true, remainder: '85000.00', export_state: 'ready' });
    const G_JAN = 'b0b0b0b0-0000-4000-8000-000000000101';
    expect((await ackRemainders({
      month: JAN, docGuid: G_JAN, documentRef: 'ПР-01', rows: [{ employee_id: 1, remainder: '85000.00', content_hash: sent.content_hash }], keyId: null,
    })).accepted).toHaveLength(1);

    // dry_run по Иванову (займ исправлен на 25 000): ответ как у приёма, в БД ничего.
    const fix = [LOAN('25000.00'), WRIT('5000.00')];
    expect(await one(11, IVANOV, fix, true)).toMatchObject({
      action: 'replaced', employee_id: 1, match_reason: 'id_fot', rows: 2, total: '30000.00', counted_total: '30000.00', unmatched: [],
      lines: [{ index: 0, employee_id: 1, counted: true, skip_reason: null }, { index: 1, employee_id: 1, counted: true, skip_reason: null }],
    });
    expect(await lineCount()).toBe(3);
    expect((await jan([1])).get(1)!.remainder).toBe('85000.00');

    // Сообщение v11: у Иванова 30 000 вместо 35 000 — остаток 90 000; отметка «К выплате» не действует, 1С видит changed.
    // Кузнецов не затронут: тот же остаток и хеш строки.
    expect(await one(11, IVANOV, fix)).toMatchObject({ action: 'replaced', stored_version: 11, counted_total: '30000.00' });
    const after = await jan([1, 8]);
    expect(after.get(1)).toMatchObject({ ready: true, remainder: '90000.00' });
    expect(after.get(1)!.counted_deductions.map(line => [line.source, line.amount])).toEqual([['salary', '25000.00'], ['bonus', '5000.00']]);
    expect(after.get(8)).toMatchObject({ remainder: '98000.00', content_hash: before.get(8)!.content_hash });
    expect((await jan([1], true)).get(1)).toMatchObject({ ready: false, reasons: ['not_approved'], remainder: null, export_state: 'changed' });
    // Экран и журнал: число строк и сумма снимка — по строкам пары; в журнале — только строки Иванова «до».
    expect(await sql(`SELECT version::int AS v, rows_count, total::text AS total FROM payroll_1c_deduction_snapshots WHERE month = '2027-01-01'`))
      .toEqual([{ v: 10, rows_count: 3, total: '32000.00' }]);
    const [journal] = await sql(`SELECT action, version_before::int AS b, version_after::int AS a, employee_id, id_fot_1c, previous_lines
                                   FROM payroll_1c_deduction_journal WHERE month = '2027-01-01' ORDER BY id DESC LIMIT 1`);
    expect(journal).toMatchObject({ action: 'employee', b: 10, a: 11, employee_id: 1, id_fot_1c: 1 });
    expect((journal.previous_lines as Array<{ amount: number }>).map(line => Number(line.amount))).toEqual([30000, 5000]);

    // Повтор — unchanged; тот же номер с другим составом — 409; номер снимка без своего сообщения — 409; старше — stale.
    expect((await one(11, IVANOV, [...fix].reverse())).action).toBe('unchanged');
    await expect(one(11, IVANOV, [LOAN('25000.01')])).rejects.toMatchObject({ status: 409, code: 'revision_conflict' });
    await expect(one(10, KUZ, [THIRD('1.00')])).rejects.toMatchObject({ status: 409, code: 'revision_conflict' });
    expect(await one(10, IVANOV, [LOAN('1.00')])).toMatchObject({ action: 'stale', stored_version: 11 });
    expect((await jan([1])).get(1)!.remainder).toBe('90000.00');

    // Иванов v13 (займ 20 000), затем опоздавший снимок v12 (сформирован раньше: Иванов по-старому, Кузнецов 3 000):
    // Кузнецов обновлён, строки Иванова — новее снимка, остались.
    await one(13, IVANOV, [LOAN('20000.00')]);
    const late = await snap(12, [{ employee: IVANOV, ...LOAN('25000.00') }, { employee: IVANOV, ...WRIT('5000.00') }, { employee: KUZ, ...THIRD('3000.00') }]);
    expect(late).toMatchObject({
      action: 'replaced', counted_total: '3000.00', kept_newer: [{ employee_id: 1, id_all: null, version: 13 }],
      lines: [
        { index: 0, employee_id: 1, counted: false, skip_reason: 'superseded' },
        { index: 1, employee_id: 1, counted: false, skip_reason: 'superseded' },
        { index: 2, employee_id: 8, counted: true, skip_reason: null },
      ],
    });
    expect(late.warnings.map(warning => warning.code)).toContain('superseded_rows');
    const merged = await jan([1, 8]);
    expect(merged.get(1)!.remainder).toBe('100000.00');
    expect(merged.get(8)!.remainder).toBe('97000.00');
    // Свежий снимок v14 — снова всё по снимку; версии сотрудников ≤ 14 удалены; опоздавший повтор Иванова v13 — stale.
    expect(await snap(14, [{ employee: IVANOV, ...LOAN('20000.00') }, { employee: KUZ, ...THIRD('3000.00') }]))
      .toMatchObject({ action: 'replaced', kept_newer: [], counted_total: '23000.00' });
    expect(await sql('SELECT count(*)::int AS n FROM payroll_1c_deduction_person_versions')).toEqual([{ n: 0 }]);
    expect(await one(13, IVANOV, [LOAN('20000.00')])).toMatchObject({ action: 'stale', stored_version: 14 });

    // rows: [] — удержаний у Иванова больше нет; Кузнецов не затронут.
    expect(await one(15, IVANOV, [])).toMatchObject({ action: 'replaced', rows: 0, total: '0.00', lines: [] });
    expect((await jan([1])).get(1)!.remainder).toBe('120000.00');
    expect(await lineCount()).toBe(1);

    // Кузнецов по коду физлица (раньше по ID_FOT) — его строка заменена, не удвоена.
    expect(await one(16, { id_all: ID_ALL_8, full_name: 'Кузнецов Кузьма' }, [THIRD('1000.00')]))
      .toMatchObject({ action: 'replaced', employee_id: 8, match_reason: 'id_all', counted_total: '1000.00' });
    expect(await lineCount()).toBe(1);
    expect((await jan([8])).get(8)!.remainder).toBe('99000.00');

    // Не найден, по ФИО похож на Иванова — строка хранится, остаток Иванова не отдаётся; пустым сообщением снята.
    const STRANGER: Person = { id_all: 'dead0000-0000-4000-8000-000000000101', full_name: 'Иванов Иван' };
    expect(await one(17, STRANGER, [LOAN('500.00')])).toMatchObject({
      action: 'replaced', employee_id: null, match_reason: 'not_found', counted_total: '0.00',
      unmatched: [expect.objectContaining({ index: 0, reason: 'not_found' })],
    });
    expect((await jan([1])).get(1)).toMatchObject({ ready: false, remainder: null });
    expect((await jan([1])).get(1)!.reasons).toContain('unmatched_deduction');
    expect(await one(18, STRANGER, [])).toMatchObject({ action: 'replaced', unmatched: [] });
    expect((await jan([1])).get(1)).toMatchObject({ ready: true, remainder: '120000.00' });

    // Снимок месяца по-прежнему заменяет всех: снимок с одним Ивановым снимает строку Кузнецова — предупреждение.
    const only = await snap(19, [{ employee: IVANOV, ...LOAN('1000.00') }]);
    expect(only.warnings.map(warning => warning.code)).toContain('employees_dropped');
    expect((await jan([8])).get(8)!.remainder).toBe('100000.00');
    expect(await sql(`SELECT rows_count, total::text AS total FROM payroll_1c_deduction_snapshots WHERE month = '2027-01-01'`))
      .toEqual([{ rows_count: 1, total: '1000.00' }]);
  });
});
