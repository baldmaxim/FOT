import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Окно «Расчётные листы» (миграция 393) на настоящем PostgreSQL: состав месяца как у «Расчётов» (охват, подрядчики,
// принятый позже, уволенный в месяце и раньше, архив), время первого просмотра, выбор «В личном кабинете» (новый
// месяц — 'fot', '1c' не трогается и не снимается, видимый — последний), листок любого месяца с источником отметки, доступ в ЛК
// (галочка сотрудника и «Всем сотрудникам») — тем же предикатом, что page-гейт ЛК.
// Сборка листка подменена (её проверяет employee-payslip.pg.test). Только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД.

const PG_URL = process.env.FOT_TEST_PG_URL;
const ARCHIVE = 'f0000000-0000-4000-8000-000000000000';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));
const built = vi.hoisted(() => ({ calls: [] as unknown[][] }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(20, (value: string) => Number(value));
  types.setTypeParser(1082, (value: string) => value);
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 3 }) : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
    withTransaction: async <T,>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
      if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
      const client = await pg.pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
});
vi.mock('./payroll-registry-scope.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./payroll-registry-scope.service.js')>()),
  resolvePayrollArchiveDepartmentId: vi.fn(async () => 'f0000000-0000-4000-8000-000000000000'),
}));
vi.mock('./employee-payslip.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./employee-payslip.service.js')>()),
  buildEmployeePayslip: vi.fn(async (...args: unknown[]) => {
    built.calls.push(args);
    return { state: 'not_ready', month: args[1] };
  }),
}));

const {
  getAdminPayslip, getPayslipVisibleMonthState, listPayslipRoster, loadPayslipDepartmentSubtree, setEmployeePayslipAccess,
  setEmployeesPayslipAccess,
  setPayslipAccessAll, setVisiblePayslipMonth,
} = await import('./payroll-payslips-admin.service.js');
const { getPublishedPayslipMonth } = await import('./employee-payslip.service.js');
const { hasEmployeePayslipAccess } = await import('../employee-payslip-access.service.js');

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../../docs/migrations/${name}`, import.meta.url)), 'utf8');
const q = async (sql: string, params: unknown[] = []) => (await pg.pool!.query(sql, params)).rows;

const ROOT = '00000000-0000-4000-8000-000000000000';
const D1 = 'a1000000-0000-4000-8000-000000000000';
const D2 = 'a2000000-0000-4000-8000-000000000000';
const CONTR = 'c0000000-0000-4000-8000-000000000000';
const DC = 'c1000000-0000-4000-8000-000000000000';
const ALL = { contractorRootId: CONTR, departmentIds: null };
const req = { user: { id: 'u1', employee_id: 1 } } as never;

describe.skipIf(!PG_URL)('payroll-payslips-admin — PostgreSQL', () => {
  beforeAll(async () => {
    await q(`DROP TABLE IF EXISTS employee_payslip_views, employee_payslip_access, employee_payslip_months, system_settings,
               access_pages, payroll_1c_payout_lines, payroll_1c_payout_documents, payroll_paid_amounts, skud_daily_summary,
               attendance_adjustments, employee_assignments, employee_dismissal_events, user_profiles, employees,
               org_departments CASCADE`);
    await q(`CREATE TABLE org_departments (id uuid PRIMARY KEY, parent_id uuid, name text NOT NULL)`);
    await q(`CREATE OR REPLACE FUNCTION public.get_descendant_department_ids(p_root_ids uuid[]) RETURNS TABLE(id uuid)
               LANGUAGE sql STABLE AS $$
               WITH RECURSIVE tree AS (
                 SELECT d.id, d.parent_id FROM org_departments d WHERE d.id = ANY(p_root_ids)
                 UNION ALL SELECT d.id, d.parent_id FROM org_departments d JOIN tree t ON d.parent_id = t.id)
               SELECT t.id FROM tree t $$`);
    await q(`CREATE TABLE employees (id int PRIMARY KEY, full_name text, employment_status text NOT NULL DEFAULT 'active',
               is_archived boolean NOT NULL DEFAULT false, org_department_id uuid, hire_date date, dismissal_date date,
               excluded_from_timesheet_date date)`);
    await q('CREATE TABLE employee_assignments (employee_id int, org_department_id uuid, effective_from date NOT NULL, effective_to date)');
    await q(`CREATE TABLE employee_dismissal_events (id serial PRIMARY KEY, employee_id int, from_department_id uuid,
               dismissal_date date, cancelled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`);
    await q('CREATE TABLE payroll_paid_amounts (employee_id int, month date, item_code text, amount numeric(12,2))');
    await q('CREATE TABLE payroll_1c_payout_documents (id bigserial PRIMARY KEY, period_month date)');
    await q('CREATE TABLE payroll_1c_payout_lines (document_id bigint, employee_id int, amount numeric(12,2), period_month date)');
    await q('CREATE TABLE skud_daily_summary (employee_id int, date date, total_minutes int)');
    await q('CREATE TABLE attendance_adjustments (employee_id int, work_date date)');
    await q('CREATE TABLE user_profiles (id uuid PRIMARY KEY, employee_id int)');
    await q(`CREATE TABLE system_settings (key text PRIMARY KEY, value text, description text, is_secret boolean NOT NULL DEFAULT false,
               updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid)`);
    await q(`CREATE TABLE access_pages (
               key text PRIMARY KEY, label text NOT NULL, group_code text NOT NULL, group_label text NOT NULL,
               surface text NOT NULL, supports_edit boolean NOT NULL DEFAULT true,
               requires_data_scope boolean NOT NULL DEFAULT false, requires_employee_variant boolean NOT NULL DEFAULT false,
               sort_order integer NOT NULL DEFAULT 0, is_active boolean NOT NULL DEFAULT true,
               is_system boolean NOT NULL DEFAULT true, area text NOT NULL DEFAULT 'admin',
               created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);

    await q(`INSERT INTO org_departments (id, parent_id, name) VALUES
      ($1, NULL, 'Объект'), ($2, $1, 'ЛИНИЯ-Общестрой'), ($3, $1, 'бр.Хайдаров Н.И.'), ($4, $1, 'Подрядные организации'),
      ($5, $4, 'ООО Подряд'), ($6, $1, 'Уволенные')`, [ROOT, D1, D2, CONTR, DC, ARCHIVE]);
    await q(`INSERT INTO employees (id, full_name, employment_status, is_archived, org_department_id, hire_date, dismissal_date) VALUES
      (2520, 'Есенов Максим Николаевич', 'active', false, $1, '2026-05-12', NULL),
      (2394, 'Пашаева Луарат Рамазановна', 'active', false, $2, '2026-04-21', NULL),
      (3, 'Подрядов Пётр', 'active', false, $3, '2025-01-01', NULL),
      (4, 'Новиков Ной', 'active', false, $1, '2026-11-05', NULL),
      (5, 'Абдуалимов Жамшид Абдугаффарович', 'fired', false, $4, '2025-01-01', '2026-10-26'),
      (6, 'Сидоров Сидор', 'fired', false, $4, '2025-01-01', '2026-09-20'),
      (7, 'Архивный Аркадий', 'active', true, $1, '2025-01-01', NULL)`, [D1, D2, DC, ARCHIVE]);
    await q(`INSERT INTO employee_assignments VALUES
      (2520, $1, '2026-05-12', NULL), (2394, $2, '2026-04-21', NULL), (3, $3, '2025-01-01', NULL), (4, $1, '2026-11-05', NULL),
      (5, $1, '2025-01-01', '2026-10-26'), (5, $4, '2026-10-27', NULL), (6, $1, '2025-01-01', '2026-09-20'),
      (6, $4, '2026-09-21', NULL), (7, $1, '2025-01-01', NULL)`, [D1, D2, DC, ARCHIVE]);
    await q(`INSERT INTO employee_dismissal_events (employee_id, from_department_id, dismissal_date)
             VALUES (5, $1, '2026-10-26'), (6, $1, '2026-09-20')`, [D1]);
    // Абдуалимов уволен 26.10 — в октябре по проходу до увольнения.
    await q(`INSERT INTO skud_daily_summary VALUES (5, '2026-10-05', 480)`);
    // Учётки: у Есенова две, у Пашаевой одна, у Абдуалимова нет.
    await q(`INSERT INTO user_profiles VALUES ('b1000000-0000-4000-8000-000000000000', 2520),
      ('b2000000-0000-4000-8000-000000000000', 2520), ('b3000000-0000-4000-8000-000000000000', 2394)`);

    await q(read('353_employee_payslip.sql'));
    await q(read('393_employee_payslip_views.sql'));
  });

  beforeEach(async () => {
    built.calls = [];
    await q('TRUNCATE employee_payslip_views');
    await q(`DELETE FROM employee_payslip_months WHERE month >= '2026-09-01'`);
    // Доступ — как после миграции 353 на проде: Есенов и Пашаева, «всем» выключено.
    await q('DELETE FROM employee_payslip_access WHERE employee_id NOT IN (2520, 2394)');
    await q('INSERT INTO employee_payslip_access (employee_id) VALUES (2520), (2394) ON CONFLICT DO NOTHING');
    await q(`UPDATE system_settings SET value = 'false', updated_by = NULL WHERE key = 'employee_payslip_for_all'`);
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('состав октября: штат охвата и уволенный в месяце; без подрядчика, принятого позже, уволенного раньше и архива', async () => {
    await q(`INSERT INTO employee_payslip_views (employee_id, month, viewed_at) VALUES
      (2520, '2026-10-01', '2026-12-03 11:05:07+00'), (2394, '2026-09-01', '2026-11-02 08:00:00+00')`);
    const roster = await listPayslipRoster(ALL, '2026-10');
    expect(roster.access_all).toBe(false);
    expect(roster.rows).toEqual([
      {
        employee_id: 5, full_name: 'Абдуалимов Жамшид Абдугаффарович', department_name: 'ЛИНИЯ-Общестрой', department_id: D1,
        viewed_at: null, in_access_list: false, has_account: false,
      },
      {
        employee_id: 2520, full_name: 'Есенов Максим Николаевич', department_name: 'ЛИНИЯ-Общестрой', department_id: D1,
        viewed_at: '2026-12-03T11:05:07Z', in_access_list: true, has_account: true,
      },
      {
        employee_id: 2394, full_name: 'Пашаева Луарат Рамазановна', department_name: 'бр.Хайдаров Н.И.', department_id: D2,
        viewed_at: null, in_access_list: true, has_account: true,
      },
    ]);
  });

  it('охват: только свои отделы; пустой охват — пусто', async () => {
    expect((await listPayslipRoster({ contractorRootId: CONTR, departmentIds: [D2] }, '2026-10')).rows.map(row => row.employee_id))
      .toEqual([2394]);
    expect((await listPayslipRoster({ contractorRootId: CONTR, departmentIds: [] }, '2026-10')).rows).toEqual([]);
  });

  it('«В личном кабинете»: видимый — выбранный; позже — снимаются fot, 1С не снимается; раньше 1С — locked_1c', async () => {
    const marks = async () => q(`SELECT to_char(month, 'YYYY-MM') AS month, source FROM employee_payslip_months
                                 WHERE month >= '2026-08-01' ORDER BY 1`);
    expect(await getPayslipVisibleMonthState()).toEqual({ month: '2026-08', min_month: '2026-08' });

    expect(await setVisiblePayslipMonth('2026-10')).toEqual({ result: 'changed', previous: '2026-08' });
    expect(await getPublishedPayslipMonth()).toEqual({ month: '2026-10', source: 'fot' });
    expect(await setVisiblePayslipMonth('2026-10')).toEqual({ result: 'same', previous: '2026-10' });

    // Назад на сентябрь: октябрь снят, сентябрь отмечен.
    expect(await setVisiblePayslipMonth('2026-09')).toEqual({ result: 'changed', previous: '2026-10' });
    expect(await marks()).toEqual([{ month: '2026-08', source: '1c' }, { month: '2026-09', source: 'fot' }]);

    // Назад на август: отметки ФОТ позже сняты, август — по-прежнему 1С.
    expect(await setVisiblePayslipMonth('2026-08')).toEqual({ result: 'changed', previous: '2026-09' });
    expect(await marks()).toEqual([{ month: '2026-08', source: '1c' }]);
    expect(await getPublishedPayslipMonth()).toEqual({ month: '2026-08', source: '1c' });

    // Раньше последнего месяца 1С нельзя: июль/август 1С не снимаются.
    expect(await setVisiblePayslipMonth('2026-06')).toEqual({ result: 'locked_1c', min_month: '2026-08' });
    expect(await getPayslipVisibleMonthState()).toEqual({ month: '2026-08', min_month: '2026-08' });

    // Два редактора разом: по очереди (блокировка), видимым остаётся один из выбранных.
    await Promise.all([setVisiblePayslipMonth('2026-10'), setVisiblePayslipMonth('2026-09')]);
    expect(['2026-09', '2026-10']).toContain((await getPublishedPayslipMonth())?.month);
    expect((await marks())[0]).toEqual({ month: '2026-08', source: '1c' });
  });

  it('листок любого месяца: источник отметки (нет — fot), просмотр, видимый месяц и доступ сотрудника', async () => {
    await q(`INSERT INTO employee_payslip_views (employee_id, month, viewed_at) VALUES (2520, '2026-10-01', '2026-12-03 11:05:07+00')`);
    await setVisiblePayslipMonth('2026-10');

    expect(await getAdminPayslip(2520, '2026-10', req)).toEqual({
      payslip: { state: 'not_ready', month: '2026-10' },
      viewed_at: '2026-12-03T11:05:07Z',
      visible_month: '2026-10',
      employee_access: true,
    });
    expect(built.calls[0]?.slice(0, 3)).toEqual([2520, '2026-10', 'fot']);

    await getAdminPayslip(2520, '2026-08', req);
    expect(built.calls[1]?.slice(0, 3)).toEqual([2520, '2026-08', '1c']);

    // Неотмеченный сентябрь — как fot; Абдуалимова нет в списке ЛК — доступа нет.
    expect(await getAdminPayslip(5, '2026-09', req)).toMatchObject({ viewed_at: null, employee_access: false });
    expect(built.calls[2]?.slice(0, 3)).toEqual([5, '2026-09', 'fot']);
  });

  it('галочка «Доступ в ЛК»: открыть, повтор без изменений, снять — тем же предикатом, что ЛК', async () => {
    const inList = async (id: number) => (await listPayslipRoster(ALL, '2026-10')).rows.find(row => row.employee_id === id)?.in_access_list;
    expect(await hasEmployeePayslipAccess(5)).toBe(false);

    expect(await setEmployeePayslipAccess(5, true)).toBe(true);
    expect(await setEmployeePayslipAccess(5, true)).toBe(false);
    expect(await inList(5)).toBe(true);
    expect(await hasEmployeePayslipAccess(5)).toBe(true);
    expect(await getAdminPayslip(5, '2026-10', req)).toMatchObject({ employee_access: true });

    expect(await setEmployeePayslipAccess(5, false)).toBe(true);
    expect(await setEmployeePayslipAccess(5, false)).toBe(false);
    expect(await inList(5)).toBe(false);
    expect(await hasEmployeePayslipAccess(5)).toBe(false);
    // Остальных не задело.
    expect(await q('SELECT employee_id FROM employee_payslip_access ORDER BY 1')).toEqual([{ employee_id: 2394 }, { employee_id: 2520 }]);
  });

  it('«Всем сотрудникам»: включить и выключить; список галочек сохраняется; нет строки настройки — создаётся', async () => {
    const editor = 'e0000000-0000-4000-8000-000000000000';
    expect(await setPayslipAccessAll(false, editor)).toBe(false);
    expect(await q(`SELECT updated_by FROM system_settings WHERE key = 'employee_payslip_for_all'`)).toEqual([{ updated_by: null }]);

    expect(await setPayslipAccessAll(true, editor)).toBe(true);
    expect(await setPayslipAccessAll(true, editor)).toBe(false);
    expect(await listPayslipRoster(ALL, '2026-10')).toMatchObject({ access_all: true });
    expect(await hasEmployeePayslipAccess(5)).toBe(true);
    expect(await q(`SELECT value, updated_by FROM system_settings WHERE key = 'employee_payslip_for_all'`))
      .toEqual([{ value: 'true', updated_by: editor }]);

    expect(await setPayslipAccessAll(false, editor)).toBe(true);
    expect(await listPayslipRoster(ALL, '2026-10')).toMatchObject({ access_all: false });
    expect(await hasEmployeePayslipAccess(5)).toBe(false);
    expect(await hasEmployeePayslipAccess(2520)).toBe(true);
    expect(await q('SELECT employee_id FROM employee_payslip_access ORDER BY 1')).toEqual([{ employee_id: 2394 }, { employee_id: 2520 }]);

    await q(`DELETE FROM system_settings WHERE key = 'employee_payslip_for_all'`);
    expect(await listPayslipRoster(ALL, '2026-10')).toMatchObject({ access_all: false });
    expect(await setPayslipAccessAll(true, editor)).toBe(true);
    expect(await hasEmployeePayslipAccess(5)).toBe(true);
    expect(await setPayslipAccessAll(false, editor)).toBe(true);
  });

  it('«отделу»: открыть и закрыть пачкой — возвращает изменившихся, повтор — пусто, остальных не задевает', async () => {
    const list = async () => (await q('SELECT employee_id FROM employee_payslip_access ORDER BY 1')).map(row => row.employee_id);
    // ЛИНИЯ-Общестрой октября: Абдуалимов 5 (без доступа) и Есенов 2520 (уже открыт).
    const dept = (await listPayslipRoster(ALL, '2026-10')).rows.filter(row => row.department_id === D1).map(row => row.employee_id);
    expect(dept).toEqual([5, 2520]);

    expect(await setEmployeesPayslipAccess(dept, true)).toEqual([5]);
    expect(await setEmployeesPayslipAccess(dept, true)).toEqual([]);
    expect(await list()).toEqual([5, 2394, 2520]);
    expect(await hasEmployeePayslipAccess(5)).toBe(true);

    expect(await setEmployeesPayslipAccess(dept, false)).toEqual([5, 2520]);
    expect(await setEmployeesPayslipAccess(dept, false)).toEqual([]);
    expect(await list()).toEqual([2394]);
    expect(await setEmployeesPayslipAccess([], true)).toEqual([]);
  });

  it('«отделу» — поддерево: сам узел и вложенные; нет подразделения — null', async () => {
    const root = await loadPayslipDepartmentSubtree(ROOT);
    expect(root?.name).toBe('Объект');
    expect([...(root?.ids ?? [])].sort()).toEqual([ROOT, D1, D2, CONTR, DC, ARCHIVE].sort());
    expect(await loadPayslipDepartmentSubtree(D1)).toEqual({ name: 'ЛИНИЯ-Общестрой', ids: [D1] });
    expect(await loadPayslipDepartmentSubtree('d0000000-0000-4000-8000-000000000000')).toBeNull();
  });
});
