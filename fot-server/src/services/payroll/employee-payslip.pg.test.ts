import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Расчётный лист в ЛК (миграции 353, 393) на настоящем PostgreSQL: миграции и повтор, доступ по списку / «всем», виден
// только последний отмеченный месяц и только если сотрудник в нём есть, листок 1С (статьи, выплаты по виду, сальдо),
// ФОТ-месяц (не готов без закрытой основы, полного расчёта или ведомостей), удержания 1С (413) в сальдо, первый просмотр.
// Табель и расчёт ФОТ подменены (их проверяют свои тесты). Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД.

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));
const fx = vi.hoisted(() => ({
  closed: new Map<string, { workday: number; dayoff: number }>(),
  live: null as { workday: number; dayoff: number } | null,
  calc: null as unknown,
  calcCalls: [] as unknown[][],
  gph: false,
  deductions: null as unknown,
}));

vi.mock('../../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(20, (value: string) => Number(value));
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 3 }) : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
  };
});

// Закрытая основа табеля: ключ — месяц; нет ключа — не закрыт.
vi.mock('./payroll-month-basis.service.js', () => ({
  loadMonthBasisSources: vi.fn(async (_ids: number[], month: string) => new Map([[2520, [{ month }]]])),
  assembleMonthBasis: vi.fn((sources: Array<{ month: string }>) => {
    const days = fx.closed.get(sources[0]?.month ?? '');
    return days
      ? { state: 'closed', workdayDates: Array(days.workday).fill('d'), dayoffDates: Array(days.dayoff).fill('d') }
      : { state: 'not_closed', reason: 'not_covered' };
  }),
}));
vi.mock('../timesheet-export.service.js', () => ({ fetchTimesheetDataForEmployees: vi.fn(async () => ({})) }));
// «ФСС в ЗП» (411) — в стабе схемы реестров ФСС нет: без строк.
vi.mock('./payroll-fss.journal.js', () => ({ listEmployeeFssSalary: vi.fn(async () => []) }));
// Удержания 1С (413): правило учёта проверяет pg-тест остатка, здесь — что с ними делает листок.
vi.mock('./payroll-1c-deductions.service.js', () => ({
  loadDeductions1c: vi.fn(async (ids: number[]) => new Map(fx.deductions ? [[ids[0], fx.deductions]] : [])),
}));
vi.mock('./payroll-payslip.service.js', () => ({
  splitWorkedDays: vi.fn(() => fx.live),
  loadPayslipSchedules: vi.fn(async () => [{ name: 'ОФИС пятидневка', from: '2026-10-01', to: '2026-10-31' }]),
}));
vi.mock('./payroll-calc.service.js', () => ({
  getPayoutForEmployees: vi.fn(async (...args: unknown[]) => {
    fx.calcCalls.push(args);
    return new Map(fx.calc ? [[2520, fx.calc]] : []);
  }),
}));
// Условия: только признак договора ГПХ (остальное читает подменённый расчёт).
vi.mock('./payroll-terms.service.js', () => ({
  getTermsForPeriod: vi.fn(async (ids: number[]) => new Map(fx.gph
    ? [[ids[0], [{ contract_type: 'gph', effective_from: '2026-10-01', effective_to: null }]]]
    : [])),
}));
vi.mock('./payroll-vacation.service.js', () => ({
  getVacationBalance: vi.fn(async () => ({ current_days: '16.31', until: '2026-11-06' })),
}));

const { hasEmployeePayslipAccess } = await import('../employee-payslip-access.service.js');
const {
  buildEmployeePayslip, getEmployeePayslip, getEmployeeVacationLeft, listEmployeePayslipMonths, markEmployeePayslipViewed,
} = await import('./employee-payslip.service.js');

const readMigration = (name: string): string => readFileSync(
  fileURLToPath(new URL(`../../../../docs/migrations/${name}`, import.meta.url)),
  'utf8',
);
const MIGRATION_353 = readMigration('353_employee_payslip.sql');
const MIGRATION_393 = readMigration('393_employee_payslip_views.sql');

const YESENOV = 2520;
const PASHAEVA = 2394;
const OTHER = 2329;
const req = { user: { id: 'u1', employee_id: YESENOV } } as never;

const q = async (sql: string, params?: unknown[]) => (await pg.pool!.query(sql, params)).rows;

const pgCode = async (sql: string): Promise<string | undefined> => {
  try {
    await pg.pool!.query(sql);
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
};

describe.skipIf(!PG_URL)('расчётный лист в ЛК (353)', () => {
  beforeAll(async () => {
    await q(`
      DROP TABLE IF EXISTS public.employee_payslip_views, public.employee_payslip_access, public.employee_payslip_months,
        public.payroll_paid_amounts,
        public.payroll_1c_payout_lines, public.payroll_1c_payout_documents, public.system_settings, public.access_pages,
        public.positions CASCADE;
      DROP TABLE IF EXISTS public.employees CASCADE;
      CREATE TABLE public.positions (id integer PRIMARY KEY, name text);
      CREATE TABLE public.employees (
        id integer PRIMARY KEY, full_name text, position_id integer, hire_date date, dismissal_date date,
        org_department_id uuid, employment_status text DEFAULT 'active', excluded_from_timesheet_date date);
      CREATE TABLE public.system_settings (
        key text PRIMARY KEY, value text, description text, is_secret boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid);
      CREATE TABLE public.access_pages (
        key text PRIMARY KEY, label text NOT NULL, group_code text NOT NULL, group_label text NOT NULL,
        surface text NOT NULL, supports_edit boolean NOT NULL DEFAULT true,
        requires_data_scope boolean NOT NULL DEFAULT false, requires_employee_variant boolean NOT NULL DEFAULT false,
        sort_order integer NOT NULL DEFAULT 0, is_active boolean NOT NULL DEFAULT true,
        is_system boolean NOT NULL DEFAULT true, area text NOT NULL DEFAULT 'admin',
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE public.payroll_paid_amounts (
        employee_id integer, month date, item_code text, amount numeric(12,2), PRIMARY KEY (employee_id, month, item_code));
      CREATE TABLE public.payroll_1c_payout_documents (
        id bigserial PRIMARY KEY, doc_number text, zup2_number text, doc_date date, period_month date, payment_method text,
        organization_inn text NOT NULL DEFAULT '7736255508');
      CREATE TABLE public.payroll_1c_payout_lines (
        document_id bigint REFERENCES public.payroll_1c_payout_documents(id), line_no integer, employee_id integer,
        amount numeric(12,2), period_month date);
      INSERT INTO public.positions (id, name) VALUES (1, 'Разработчик');
      INSERT INTO public.employees (id, full_name, position_id, hire_date) VALUES
        (${YESENOV}, 'Есенов Максим Николаевич', 1, '2026-05-12'),
        (${PASHAEVA}, 'Пашаева Луарат Рамазановна', NULL, '2026-04-21'),
        (${OTHER}, 'Берсенев Алексей Владимирович', NULL, '2026-04-21');
    `);
    await q(MIGRATION_353);
    await q(MIGRATION_353);
    await q(MIGRATION_393);
    await q(MIGRATION_393);
  });

  beforeEach(async () => {
    await q(`TRUNCATE public.payroll_paid_amounts, public.payroll_1c_payout_lines, public.payroll_1c_payout_documents,
      public.employee_payslip_views`);
    await q(`UPDATE public.system_settings SET value = 'false' WHERE key = 'employee_payslip_for_all'`);
    await q(`DELETE FROM public.employee_payslip_months WHERE month >= '2026-09-01'`);
    fx.closed = new Map();
    fx.live = null;
    fx.calc = null;
    fx.calcCalls = [];
    fx.gph = false;
    fx.deductions = null;
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('миграция: список Есенов + Пашаева, май–август 1С, «всем» выключено, страница ЛК без правки', async () => {
    expect((await q('SELECT employee_id FROM employee_payslip_access ORDER BY 1')).map(row => row.employee_id))
      .toEqual([PASHAEVA, YESENOV]);
    expect(await q(`SELECT to_char(month, 'YYYY-MM') AS month, source FROM employee_payslip_months ORDER BY 1`)).toEqual([
      { month: '2026-05', source: '1c' },
      { month: '2026-06', source: '1c' },
      { month: '2026-07', source: '1c' },
      { month: '2026-08', source: '1c' },
    ]);
    expect(await q(`SELECT value FROM system_settings WHERE key = 'employee_payslip_for_all'`)).toEqual([{ value: 'false' }]);
    expect(await q(`SELECT surface, area, supports_edit, group_code FROM access_pages WHERE key = '/employee/payslip'`))
      .toEqual([{ surface: 'page', area: 'personal', supports_edit: false, group_code: 'lk' }]);
  });

  it('CHECK: месяц — 1-е число, источник — 1c или fot', async () => {
    expect(await pgCode(`INSERT INTO employee_payslip_months (month, source) VALUES ('2026-09-15', '1c')`)).toBe('23514');
    expect(await pgCode(`INSERT INTO employee_payslip_months (month, source) VALUES ('2026-09-01', 'zup')`)).toBe('23514');
  });

  it('доступ: список, «всем» (только ровно true), без сотрудника — нет', async () => {
    await expect(hasEmployeePayslipAccess(YESENOV)).resolves.toBe(true);
    await expect(hasEmployeePayslipAccess(OTHER)).resolves.toBe(false);
    await q(`UPDATE system_settings SET value = 'TRUE' WHERE key = 'employee_payslip_for_all'`);
    await expect(hasEmployeePayslipAccess(OTHER)).resolves.toBe(false);
    await q(`UPDATE system_settings SET value = 'true' WHERE key = 'employee_payslip_for_all'`);
    await expect(hasEmployeePayslipAccess(OTHER)).resolves.toBe(true);
    await expect(hasEmployeePayslipAccess(null)).resolves.toBe(false);
    await q(`DELETE FROM system_settings WHERE key = 'employee_payslip_for_all'`);
    await expect(hasEmployeePayslipAccess(OTHER)).resolves.toBe(false);
    await q(MIGRATION_353);
  });

  it('удаление сотрудника снимает его из списка', async () => {
    await q(`INSERT INTO employees (id, full_name) VALUES (9001, 'Удаляемый')`);
    await q(`INSERT INTO employee_payslip_access (employee_id) VALUES (9001)`);
    await q(`DELETE FROM employees WHERE id = 9001`);
    expect(await q(`SELECT 1 FROM employee_payslip_access WHERE employee_id = 9001`)).toHaveLength(0);
  });

  it('месяц: виден только последний отмеченный и только если у сотрудника есть «Оплачено»', async () => {
    await q(`INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES
      (${YESENOV}, '2026-07-01', 'contract', 150000), (${YESENOV}, '2026-08-01', 'contract', 167142.89),
      (${YESENOV}, '2026-09-01', 'vacation', 1000), (${OTHER}, '2026-06-01', 'contract', 1)`);
    expect(await listEmployeePayslipMonths(YESENOV)).toEqual(['2026-08']);
    // Прошлые отмеченные месяцы сотруднику больше не отдаются (404).
    expect(await getEmployeePayslip(YESENOV, '2026-07', req)).toBeNull();
    expect(await getEmployeePayslip(YESENOV, '2026-09', req)).toBeNull();
    // У Берсенева в августе «Оплачено» нет — листка нет вовсе, июнь не подставляется.
    expect(await listEmployeePayslipMonths(OTHER)).toEqual([]);

    await q(`INSERT INTO employee_payslip_months (month, source) VALUES ('2026-09-01', '1c')`);
    expect(await listEmployeePayslipMonths(YESENOV)).toEqual(['2026-09']);
    expect(await getEmployeePayslip(YESENOV, '2026-08', req)).toBeNull();
  });

  it('листок 1С: статьи, должность, дни по закрытой основе, выплаты по виду, сальдо', async () => {
    await q(`INSERT INTO employee_payslip_months (month, source) VALUES ('2026-09-01', '1c')`);
    await q(`INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES
      (${YESENOV}, '2026-09-01', 'contract', 180000), (${YESENOV}, '2026-09-01', 'travel', 2730)`);
    const [advance, salary] = await q(`INSERT INTO payroll_1c_payout_documents (doc_number, doc_date, period_month, payment_method)
      VALUES ('0000-002526', '2026-10-05', '2026-09-01', 'Аванс'), ('0000-002721', '2026-10-16', '2026-09-01', 'Зарплата за месяц')
      RETURNING id`);
    await q(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, employee_id, amount) VALUES
      (${advance.id}, 1, ${YESENOV}, 30000.25), (${advance.id}, 2, ${YESENOV}, 24999.25),
      (${salary.id}, 1, ${YESENOV}, 55000.50), (${salary.id}, 2, ${OTHER}, 1)`);
    fx.closed.set('2026-09', { workday: 22, dayoff: 0 });

    const slip = await getEmployeePayslip(YESENOV, '2026-09', req);
    expect(slip).toMatchObject({
      state: 'ready',
      full_name: 'Есенов Максим Николаевич',
      position_name: 'Разработчик',
      period_from: '2026-09-01',
      period_to: '2026-09-30',
      worked_days: { workday: 22, dayoff: 0 },
      schedules: [],
      salary_parts: [],
      accrued_total: '182730.00',
      deducted_total: '0.00',
      net_total: '182730.00',
      paid_total: '110000.00',
      balance: '72730.00',
      viewed_at: null,
    });
    expect(slip && slip.state === 'ready' && slip.payouts).toEqual([
      { payment_method: 'Аванс', date: '2026-10-05', amount: '54999.50' },
      { payment_method: 'Зарплата за месяц', date: '2026-10-16', amount: '55000.50' },
    ]);
    expect(fx.calcCalls).toHaveLength(0);
  });

  it('листок 1С без закрытой основы — дни по живому табелю; без ведомостей — без сальдо', async () => {
    await q(`INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES (${YESENOV}, '2026-08-01', 'contract', 167142.89)`);
    fx.live = { workday: 21, dayoff: 1 };
    const slip = await getEmployeePayslip(YESENOV, '2026-08', req);
    expect(slip).toMatchObject({ state: 'ready', worked_days: { workday: 21, dayoff: 1 }, paid_total: null, balance: null });
  });

  it('ФОТ-месяц: виден при периоде работы; не готов без закрытой основы, полного расчёта или ведомостей', async () => {
    await q(`INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES (${YESENOV}, '2026-08-01', 'contract', 1)`);
    await q(`INSERT INTO employee_payslip_months (month, source) VALUES ('2026-10-01', 'fot')`);
    // Отмеченный октябрь закрывает август, даже если октябрь ещё не готов.
    expect(await listEmployeePayslipMonths(YESENOV)).toEqual(['2026-10']);
    expect(await getEmployeePayslip(YESENOV, '2026-08', req)).toBeNull();
    expect(await getEmployeePayslip(YESENOV, '2026-10', req)).toEqual({ state: 'not_ready', month: '2026-10' });

    fx.closed.set('2026-10', { workday: 22, dayoff: 0 });
    fx.calc = {
      state: 'closed', period_from: '2026-10-01', period_to: '2026-10-31', worked_days: { workday: 22, dayoff: 0 },
      lines: [
        {
          code: 'contract', amount: '180000.00', days: { worked: 22, norm: 22 },
          parts: [{
            kind: 'salary', from: '2026-10-01', to: '2026-10-31', salary: '180000.00', bonus: '0.00', days: 22, norm: 22,
            rounding: 'whole', amount: '180000.00',
          }],
        },
        { code: 'travel', amount: '2730.00', parts: [{ kind: 'travel', rate: '2730.00', days: 22, norm: 22, amount: '2730.00' }] },
      ],
      deductions: [], accrued: '182730.00', deducted: '0.00', net: '182730.00', missing: [],
    };
    // Ведомостей за октябрь нет — месяц не оплачен.
    expect(await getEmployeePayslip(YESENOV, '2026-10', req)).toEqual({ state: 'not_ready', month: '2026-10' });

    const docs = await q(`INSERT INTO payroll_1c_payout_documents (doc_number, doc_date, period_month, payment_method) VALUES
      ('0000-002920', '2026-11-03', '2026-10-01', 'Аванс'), ('0000-003102', '2026-11-18', '2026-10-01', 'Зарплата за месяц'),
      ('0000-003276', '2026-11-27', '2026-10-01', 'Премии') RETURNING id`);
    await q(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, employee_id, amount) VALUES
      (${docs[0].id}, 1, ${YESENOV}, 55000.50), (${docs[1].id}, 1, ${YESENOV}, 55000.50), (${docs[2].id}, 1, ${YESENOV}, 72729)`);
    const slip = await getEmployeePayslip(YESENOV, '2026-10', req);
    expect(slip).toMatchObject({
      state: 'ready',
      schedules: [{ name: 'ОФИС пятидневка', from: '2026-10-01', to: '2026-10-31' }],
      accrued_total: '182730.00',
      net_total: '182730.00',
      payouts: [
        { payment_method: 'Аванс', date: '2026-11-03', amount: '55000.50' },
        { payment_method: 'Зарплата за месяц', date: '2026-11-18', amount: '55000.50' },
        { payment_method: 'Премии', date: '2026-11-27', amount: '72729.00' },
      ],
      paid_total: '182730.00',
      balance: '0.00',
    });
    expect(slip && slip.state === 'ready' && slip.accruals[0]).toMatchObject({
      code: 'contract', amount: '180000.00', days: { worked: 22, norm: 22 }, parts: [{ kind: 'salary', days: 22, norm: 22 }],
    });
    expect(fx.calcCalls[0]?.[4]).toEqual({ fixBrigades: false });

    // ГПХ: «Сумма» месяца на «Расчётах» — ведомости 1С, расчёт ФОТ с ними не сходится — листок не показывается.
    fx.gph = true;
    expect(await getEmployeePayslip(YESENOV, '2026-10', req)).toEqual({ state: 'not_ready', month: '2026-10' });
    fx.gph = false;

    fx.calc = { ...(fx.calc as object), net: null, missing: ['no_terms'] };
    expect(await getEmployeePayslip(YESENOV, '2026-10', req)).toEqual({ state: 'not_ready', month: '2026-10' });
    fx.calc = { state: 'not_closed', reason: 'brigade_open' };
    expect(await getEmployeePayslip(YESENOV, '2026-10', req)).toEqual({ state: 'not_ready', month: '2026-10' });
  });

  it('удержания 1С (413): «Удержано при выплате» и сальдо; препятствие или учтённое в месяце 1С — не готов', async () => {
    await q(`INSERT INTO employee_payslip_months (month, source) VALUES ('2026-11-01', 'fot')`);
    fx.closed.set('2026-11', { workday: 21, dayoff: 0 });
    fx.calc = {
      state: 'closed', period_from: '2026-11-01', period_to: '2026-11-30', worked_days: { workday: 21, dayoff: 0 },
      lines: [{ code: 'contract', amount: '100000.00', parts: [] }],
      deductions: [], accrued: '100000.00', deducted: '0.00', net: '100000.00', missing: [],
    };
    const docs = await q(`INSERT INTO payroll_1c_payout_documents (doc_number, doc_date, period_month, payment_method) VALUES
      ('АВ-11', '2026-11-20', '2026-11-01', 'Аванс'), ('ПР-11', '2026-12-05', '2026-11-01', 'Премии') RETURNING id`);
    await q(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, employee_id, amount) VALUES
      (${docs[0].id}, 1, ${YESENOV}, 40000), (${docs[1].id}, 1, ${YESENOV}, 25000)`);
    const line = (kind: string, source: string, amount: string, counted: boolean, skip: string | null = null) => ({
      lineId: 1, month: '2026-11', organizationInn: '7736255508', kind, source, amount, counted, skip_reason: skip,
    });
    // Займ 30 000 и третье лицо 5 000 (сторно 1 000 того же вида) учтены; отпуск — уже в выплате, в листок не идёт.
    fx.deductions = {
      counted: '34000.00', source: '34700.00', issues: [], months: [],
      lines: [
        line('third_party', 'bonus', '5000.00', true), line('loan_repayment', 'salary', '30000.00', true),
        line('third_party', 'bonus', '-1000.00', true), line('writ_deduction', 'vacation', '700.00', false, 'already_in_payout'),
      ],
    };
    expect(await getEmployeePayslip(YESENOV, '2026-11', req)).toMatchObject({
      state: 'ready', net_total: '100000.00', paid_total: '65000.00',
      withheld: [{ kind: 'loan_repayment', amount: '30000.00' }, { kind: 'third_party', amount: '4000.00' }],
      withheld_total: '34000.00', balance: '1000.00',
    });
    // Что-то мешает учесть удержания (нет снимка, дубль с ФОТ…) — сальдо было бы неверным: «ещё не готов».
    fx.deductions = { counted: null, source: null, issues: ['pending'], months: [], lines: [] };
    expect(await getEmployeePayslip(YESENOV, '2026-11', req)).toEqual({ state: 'not_ready', month: '2026-11' });

    // Месяц 1С: «Оплачено» могло уже включать удержание — с учтённой строкой не готов, только с неучтёнными — готов без блока.
    await q(`UPDATE employee_payslip_months SET source = '1c' WHERE month = '2026-11-01'`);
    await q(`INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES (${YESENOV}, '2026-11-01', 'contract', 100000)`);
    fx.deductions = { counted: '30000.00', source: '30000.00', issues: [], months: [], lines: [line('loan_repayment', 'salary', '30000.00', true)] };
    expect(await getEmployeePayslip(YESENOV, '2026-11', req)).toEqual({ state: 'not_ready', month: '2026-11' });
    fx.deductions = { counted: '0.00', source: '700.00', issues: [], months: [], lines: [line('writ_deduction', 'vacation', '700.00', false, 'already_in_payout')] };
    expect(await getEmployeePayslip(YESENOV, '2026-11', req)).toMatchObject({
      state: 'ready', paid_total: '65000.00', withheld: [], withheld_total: null, balance: '35000.00',
    });
  });

  it('ФОТ-месяц: не работал в месяце (принят позже) — листка нет', async () => {
    await q(`INSERT INTO employees (id, full_name, hire_date) VALUES (9002, 'Принятый в ноябре', '2026-11-05')`);
    await q(`INSERT INTO employee_payslip_months (month, source) VALUES ('2026-10-01', 'fot')`);
    expect(await listEmployeePayslipMonths(9002)).toEqual([]);
    expect(await buildEmployeePayslip(9002, '2026-10', 'fot', req)).toBeNull();
    await q(`DELETE FROM employees WHERE id = 9002`);
  });

  it('первый просмотр: только видимый месяц, повтор время не меняет; листок отдаёт его', async () => {
    await q(`INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES
      (${YESENOV}, '2026-07-01', 'contract', 150000), (${YESENOV}, '2026-08-01', 'contract', 167142.89)`);
    expect(await markEmployeePayslipViewed(YESENOV, '2026-07')).toBeNull();
    expect(await q(`SELECT 1 FROM employee_payslip_views`)).toHaveLength(0);

    await q(`INSERT INTO employee_payslip_views (employee_id, month, viewed_at) VALUES (${YESENOV}, '2026-08-01', '2026-12-03 11:05:07+00')`);
    expect(await markEmployeePayslipViewed(YESENOV, '2026-08')).toBe('2026-12-03T11:05:07Z');
    expect(await q(`SELECT count(*)::int AS n FROM employee_payslip_views`)).toEqual([{ n: 1 }]);
    expect(await getEmployeePayslip(YESENOV, '2026-08', req)).toMatchObject({ viewed_at: '2026-12-03T11:05:07Z' });

    await q(`DELETE FROM employee_payslip_views`);
    const first = await markEmployeePayslipViewed(YESENOV, '2026-08');
    expect(first).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(await markEmployeePayslipViewed(YESENOV, '2026-08')).toBe(first);
  });

  it('просмотры: месяц — 1-е число; удаление сотрудника снимает его просмотры', async () => {
    expect(await pgCode(`INSERT INTO employee_payslip_views (employee_id, month) VALUES (${YESENOV}, '2026-08-15')`)).toBe('23514');
    await q(`INSERT INTO employees (id, full_name) VALUES (9003, 'Удаляемый')`);
    await q(`INSERT INTO employee_payslip_views (employee_id, month) VALUES (9003, '2026-08-01')`);
    await q(`DELETE FROM employees WHERE id = 9003`);
    expect(await q(`SELECT 1 FROM employee_payslip_views WHERE employee_id = 9003`)).toHaveLength(0);
  });

  it('неизвестный месяц и неизвестный сотрудник — null (404)', async () => {
    expect(await getEmployeePayslip(YESENOV, '2025-01', req)).toBeNull();
    expect(await getEmployeePayslip(777777, '2026-08', req)).toBeNull();
  });

  it('остаток отпуска: days = current_days, until — день счёта', async () => {
    await expect(getEmployeeVacationLeft(YESENOV, '2026-11-06')).resolves.toEqual({ days: '16.31', until: '2026-11-06' });
  });
});
