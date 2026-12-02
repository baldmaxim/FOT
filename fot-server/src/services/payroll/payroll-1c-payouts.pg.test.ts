import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// «Перечислено (1С)» на настоящем PostgreSQL (миграции 328, 366, 367, 379, 388): сопоставление строк с сотрудниками
// (кандидаты по ФИО, подрядчик в месяце исключён, авто только по одному коду физлица); выборки по месяцу строки
// (история, «Выплаты на карту», «Свод», видимость уволенного, месяцы «Расчётов»), перенос строки (367), удаление
// сотрудника; правка в «Ведомостях 1С» (388): сотрудник строки — только допустимый, итог = Σ строк, повтор — без
// записи, устаревшая ревизия и дубль номера — 409, двойная отправка — одна правка, поиск сотрудников; «Добавить» и
// «Удалить» (389): +X добавленному и −X другому — итог прежний, «Выплаты на карту» у обоих, повтор — без второй строки.
// Загрузки файлом (кнопка «Загрузить из 1С») больше нет — ведомости здесь вставляются SQL.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются). Гонять отдельно от
// других *.pg.test.ts: они дропают те же таблицы.

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(1082, (val: string) => val);
  types.setTypeParser(20, (val: string) => Number.parseInt(val, 10));
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 8 }) : null;
  const pool = () => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool;
  };
  return {
    getPool: () => pool(),
    query: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) =>
      (await pool().query(sql, params as unknown[])).rows[0] ?? null,
    withTransaction: async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
      const client = await pool().connect();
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

const CONTRACTORS = '00000000-0000-0000-0000-0000000000c0';
vi.mock('../../config/contractor.js', () => ({ getContractorRootId: async () => CONTRACTORS }));

import {
  addPayoutLine,
  deletePayoutLine,
  editPayoutHeader,
  editPayoutLine,
  PayoutEditError,
  searchPayoutEmployees,
} from './payroll-1c-payouts.edit.js';
import { matchPayoutLines } from './payroll-1c-payouts.matching.js';
import { parsePayout1cXml } from './payroll-1c-payouts.parser.js';
import { listEmployeePayouts1c, listPayouts1cMonths } from './payroll-1c-payouts.service.js';
import { cardPayoutsJoinSql } from './payroll-calc-columns.service.js';
import { payrollDismissedInMonthsSql } from './payroll-registry-scope.service.js';
import { loadPayouts } from './payroll-summary.service.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../docs/migrations/', import.meta.url));
const migration = (name: string): string => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');
const run = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);

const USER = '00000000-0000-0000-0000-0000000000aa';
const BRIGADE = '00000000-0000-0000-0000-0000000000b1';
const OTHER_BRIGADE = '00000000-0000-0000-0000-0000000000b2';
const CONTRACTOR_CO = '00000000-0000-0000-0000-0000000000c1';
const GUID = '11111111-2222-3333-4444-555555555555';
const GUID_2 = '11111111-2222-3333-4444-666666666666';
const GUID_3 = '11111111-2222-3333-4444-777777777777';
const GUID_M = '33333333-2222-3333-4444-000000000001';
const GUID_E = '33333333-2222-3333-4444-000000000002';
const GUID_H = '33333333-2222-3333-4444-000000000003';
const GUID_H2 = '33333333-2222-3333-4444-000000000004';
const ID_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const ID_B = 'aaaaaaaa-0000-0000-0000-000000000002';

interface IPerson { name: string; idAll: string | null; amount: string; brigade?: string }
// 1 и 4 — полные тёзки: 1 — бригада Петрова, 4 — сейчас у подрядчика (в сентябре — тоже, по табелю).
const IVANOV: IPerson = { name: 'Иванов Иван Иванович', idAll: ID_A, amount: '43500', brigade: 'бр.Петрова П.П.' };
const SIDOROV: IPerson = { name: 'Сидоров Сидор Сидорович', idAll: ID_B, amount: '31818,18', brigade: 'бр.Петров П.П.' };

const external = (guid: string, people: IPerson[], total: string, docNumber = '0000-000077'): Buffer => Buffer.from(
  '<?xml version="1.0" encoding="UTF-8"?><ЗУП_ВЫПЛАТЫ><имя>ВыплатаЗПнаЛС</имя><Документы><Документ>'
  + `<док_гуид>${guid}</док_гуид><номер>00003123</номер><дата><Год>2026</Год><Мес>10</Мес><День>09</День></дата>`
  + `<сумма>${total}</сумма><периодо_регистрации><Год>2026</Год><Мес>09</Мес><День>01</День></периодо_регистрации>`
  + `<НомерБазаИсточник>${docNumber}</НомерБазаИсточник><ДатаБазаИсточник><Год>2026</Год><Мес>10</Мес><День>09</День></ДатаБазаИсточник>`
  + '<СпособВыплаты>Увольнения</СпособВыплаты><фирма_представительская_инн>7736255508</фирма_представительская_инн>'
  + `<ЗарплатныйПроект></ЗарплатныйПроект><Сотрудники>${people.map(p => `<сотрудник><Сумма>${p.amount}</Сумма>`
    + `${p.idAll ? `<физ_лицо_id_all>${p.idAll}</физ_лицо_id_all>` : ''}<физ_лицо_имя>${p.name}</физ_лицо_имя>`
    + `<бригада_имя>${p.brigade ?? ''}</бригада_имя></сотрудник>`).join('')}</Сотрудники></Документ></Документы></ЗУП_ВЫПЛАТЫ>`,
  'utf8',
);

const TOTAL = '75318.18';
const HASH = 'a'.repeat(64);

interface IDocLine { name: string; amount: string; employeeId: number | null; idAll?: string; periodMonth?: string }
/** Ведомость SQL (как генератор): строки с сотрудником — confirmed, без — unmatched. */
const insertDoc = async (input: { guid: string; number: string; method?: string; period?: string; lines: IDocLine[] }): Promise<number> => {
  const total = input.lines.reduce((sum, line) => sum + Math.round(Number(line.amount) * 100), 0) / 100;
  const { rows: [doc] } = await run(
    `INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method, organization_inn,
       total_amount, content_hash, revision, origin)
     VALUES ($1::uuid, $2, '2026-10-09', $3::date, $4, '7736255508', $5::numeric, $6, 1, 'generator') RETURNING id`,
    [input.guid, input.number, input.period ?? '2026-09-01', input.method ?? 'Увольнения', total.toFixed(2), HASH],
  );
  for (const [index, line] of input.lines.entries()) {
    await run(
      `INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, person_id_all, amount, employee_id,
         resolution, resolution_reason, period_month, period_month_reason)
       VALUES ($1, $2, $3, $4, $5::uuid, $6::numeric, $7, $8, 'тест', $9::date, $10)`,
      [doc.id, index + 1, `k-${input.number}-${index + 1}`, line.name, line.idAll ?? null, line.amount, line.employeeId,
        line.employeeId === null ? 'unmatched' : 'confirmed', line.periodMonth ?? null, line.periodMonth ? 'тест: перенос' : null],
    );
  }
  return Number(doc.id);
};

const docRow = async (documentId: number) => (await run(
  `SELECT revision, doc_number, period_month::text AS period, payment_method, comment, total_amount::text AS total,
          updated_by::text AS updated_by
     FROM payroll_1c_payout_documents WHERE id = $1`,
  [documentId],
)).rows[0];
const lineRows = async (documentId: number) => (await run(
  `SELECT line_no, full_name_1c, employee_id, resolution, resolution_reason, amount::text AS amount,
          period_month::text AS period_month, period_month_reason, basis
     FROM payroll_1c_payout_lines WHERE document_id = $1 ORDER BY line_no`,
  [documentId],
)).rows;
const linesSum = async (documentId: number) => (await run(
  'SELECT COALESCE(sum(amount), 0)::text AS total FROM payroll_1c_payout_lines WHERE document_id = $1', [documentId],
)).rows[0].total;
const journal = async (documentId: number) => (await run(
  `SELECT action, revision_before, revision_after, source_format, file_name, imported_by::text AS imported_by,
          jsonb_array_length(previous_lines) AS previous_lines, previous_header IS NOT NULL AS has_header
     FROM payroll_1c_payout_imports WHERE document_id = $1 ORDER BY id`,
  [documentId],
)).rows;
const parsed = (buffer: Buffer) => parsePayout1cXml(buffer.toString('utf8'));
/** Авто-сотрудник первой строки документа. */
const matches1 = (matches: Awaited<ReturnType<typeof matchPayoutLines>>, doc: ReturnType<typeof parsed>) => (
  matches.get(doc.lines[0].lineKey)!.auto_employee_id
);
const editError = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return 'ok';
  } catch (err) {
    return err instanceof PayoutEditError ? `${err.status}: ${err.message}` : `other: ${err instanceof Error ? err.message : String(err)}`;
  }
};

describe.skipIf(!PG_URL)('«Перечислено (1С)»: сопоставление, выборки, правка — PostgreSQL', () => {
  beforeAll(async () => {
    await run(`
      DROP TABLE IF EXISTS payroll_1c_payout_imports, payroll_1c_payout_lines, payroll_1c_payout_documents,
        payroll_paid_amounts, employee_hr_profiles, employee_dismissal_events, timesheet_version_objects,
        timesheet_versions, employees, org_departments, user_profiles, payroll_1c_payout_api_states,
        payroll_1c_payout_api_batches, payroll_1c_payout_to_pay_superseded, data_api_keys CASCADE;
      CREATE TABLE user_profiles (id uuid PRIMARY KEY);
      CREATE TABLE data_api_keys (id uuid PRIMARY KEY);
      CREATE TABLE org_departments (id uuid PRIMARY KEY, parent_id uuid, name text NOT NULL);
      CREATE TABLE employees (id integer PRIMARY KEY, full_name text NOT NULL, employment_status text NOT NULL DEFAULT 'active',
        hire_date date, dismissal_date date, org_department_id uuid, is_archived boolean);
      DROP TABLE IF EXISTS skud_daily_summary, attendance_adjustments;
      CREATE TABLE skud_daily_summary (employee_id integer, date date, total_minutes integer);
      CREATE TABLE attendance_adjustments (employee_id integer, work_date date);
      CREATE TABLE employee_hr_profiles (employee_id integer PRIMARY KEY, passdesk_id_all uuid);
      CREATE TABLE employee_dismissal_events (employee_id integer, from_department_id uuid, cancelled boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE timesheet_versions (id integer PRIMARY KEY, approval_id integer, revision integer, department_id uuid,
        start_date date, end_date date);
      CREATE TABLE timesheet_version_objects (version_id integer, payload jsonb);
      CREATE TABLE payroll_paid_amounts (employee_id integer, month date, item_code text, amount numeric(12,2));
      CREATE OR REPLACE FUNCTION public.get_descendant_department_ids(p_root_ids uuid[]) RETURNS TABLE(id uuid)
        LANGUAGE sql STABLE AS $$
          WITH RECURSIVE tree AS (
            SELECT d.id FROM org_departments d WHERE d.id = ANY(p_root_ids)
            UNION ALL SELECT d.id FROM org_departments d JOIN tree t ON d.parent_id = t.id)
          SELECT tree.id FROM tree $$;
    `);
    await run(`INSERT INTO user_profiles VALUES ('${USER}')`);
    await run(`INSERT INTO org_departments (id, parent_id, name) VALUES
      ('${BRIGADE}', NULL, 'бр.Петров П.П.'), ('${OTHER_BRIGADE}', NULL, 'бр.Козлов К.К.'),
      ('${CONTRACTORS}', NULL, 'подрядные организации'), ('${CONTRACTOR_CO}', '${CONTRACTORS}', 'ТЕСТ ООО')`);
    await run(`INSERT INTO employees (id, full_name, employment_status, hire_date, dismissal_date, org_department_id) VALUES
      (1, 'Иванов Иван Иванович', 'fired', '2025-01-01', '2026-10-09', NULL),
      (2, 'Сидоров Сидор Сидорович', 'active', '2025-01-01', NULL, '${OTHER_BRIGADE}'),
      (3, 'Сидоров  Сидор сидорович', 'active', '2026-11-01', NULL, '${BRIGADE}'),
      (4, 'Иванов Иван Иванович', 'active', '2026-08-01', NULL, '${CONTRACTOR_CO}')`);
    // Уволенный 1 — отдел до увольнения; 4 в сентябре по табелю — у подрядчика.
    await run(`INSERT INTO employee_dismissal_events (employee_id, from_department_id) VALUES (1, '${BRIGADE}')`);
    await run(`INSERT INTO timesheet_versions VALUES (10, 100, 1, '${CONTRACTOR_CO}', '2026-09-01', '2026-09-15')`);
    await run(`INSERT INTO timesheet_version_objects VALUES (10, '{"employees":[{"employee_id":4,"objects":[]}]}')`);
    await run(`INSERT INTO payroll_paid_amounts VALUES (1, '2026-09-01', 'contract', 100000)`);
    await run(migration('328_payroll_1c_payouts.sql'));
    await run(migration('328_payroll_1c_payouts.sql'));
    await run(migration('367_payroll_payouts_brigade_sheet.sql'));
    await run(migration('367_payroll_payouts_brigade_sheet.sql'));
    // 379 (API, владение): загрузка файлом пишет origin = 'file', триггер её не трогает.
    await run(migration('366_payroll_1c_payouts_sm_inn.sql'));
    await run(migration('379_payroll_1c_payouts_api.sql'));
    await run(migration('388_payroll_1c_payouts_manual_edit.sql'));
    await run(migration('388_payroll_1c_payouts_manual_edit.sql'));
    await run(migration('389_payroll_1c_payout_lines_added.sql'));
    await run(migration('389_payroll_1c_payout_lines_added.sql'));
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('сопоставление: кандидаты только по ФИО, подрядчик в месяце исключён, бригада выше; без кода — не авто', async () => {
    const doc = parsed(external(GUID, [SIDOROV, IVANOV], TOTAL));
    const matches = await matchPayoutLines(doc);
    const [sidorov, ivanov] = doc.lines.map(line => matches.get(line.lineKey)!);
    expect(ivanov.auto_employee_id).toBeNull();
    expect(ivanov.candidates.map(c => c.employee_id)).toEqual([1]);
    expect(sidorov.candidates.map(c => [c.employee_id, c.brigade_match, c.worked_in_month])).toEqual([[3, true, false], [2, false, true]]);
  });

  it('сопоставление: авто по коду физлица из подтверждённых строк других ведомостей', async () => {
    const id = await insertDoc({ guid: GUID_2, number: '0000-000078', lines: [{ name: IVANOV.name, amount: '43500', employeeId: 1, idAll: ID_A }] });
    const doc = parsed(external(GUID_3, [IVANOV], '43500', '0000-000079'));
    expect(matches1(await matchPayoutLines(doc), doc)).toBe(1);
    await run('DELETE FROM payroll_1c_payout_documents WHERE id = $1', [id]);
    expect(matches1(await matchPayoutLines(doc), doc)).toBeNull();
  });

  it('сопоставление: авто по коду — только один допустимый сотрудник: подрядчик и дубль кода в карточках — не авто', async () => {
    const ID_C = 'aaaaaaaa-0000-0000-0000-000000000003';
    const ID_D = 'aaaaaaaa-0000-0000-0000-000000000004';
    await run(`INSERT INTO employee_hr_profiles VALUES (4, '${ID_C}'), (1, '${ID_D}'), (2, '${ID_D}')`);
    const doc = parsed(external('11111111-2222-3333-4444-888888888888', [{ ...IVANOV, idAll: ID_C }, { ...SIDOROV, idAll: ID_D }], TOTAL, '0000-000080'));
    const matches = await matchPayoutLines(doc);
    const lines = doc.lines.map(line => matches.get(line.lineKey)!);
    expect(lines.map(line => line.auto_employee_id)).toEqual([null, null]);
    // Подрядчик 4 не кандидат и по коду; при дубле кода оба его сотрудника — кандидаты (1 выше: совпала бригада),
    // за ними — тёзка по ФИО без кода.
    expect(lines[0].candidates.map(c => c.employee_id)).toEqual([1]);
    expect(lines[1].candidates.map(c => [c.employee_id, c.by_id_all])).toEqual([[1, true], [2, true], [3, false]]);
    await run('DELETE FROM employee_hr_profiles');
  });

  it('история сотрудника — по месяцу начисления; удаление сотрудника строки не удаляет; «Оплачено» не тронуто', async () => {
    await run(`INSERT INTO employees (id, full_name, employment_status, hire_date, org_department_id)
               VALUES (9, 'Удаляемый Тест', 'active', '2025-01-01', '${OTHER_BRIGADE}')`);
    const id = await insertDoc({ guid: GUID, number: '0000-000077', lines: [
      { name: 'Удаляемый Тест', amount: '31818', employeeId: 9 }, { name: IVANOV.name, amount: '43500', employeeId: 1 },
    ] });
    expect(await listEmployeePayouts1c(1, '2026-09', '2026-09')).toEqual([
      expect.objectContaining({ month: '2026-09', doc_number: '0000-000077', doc_date: '2026-10-09', amount: '43500.00' }),
    ]);
    expect(await listEmployeePayouts1c(1, '2026-10', '2026-12')).toEqual([]);
    await run('DELETE FROM employees WHERE id = 9');
    expect((await lineRows(id))[0]).toMatchObject({ employee_id: null, resolution: 'confirmed', amount: '31818.00' });
    expect((await run('SELECT count(*)::int AS n FROM payroll_1c_payout_lines WHERE document_id = $1', [id])).rows[0].n).toBe(2);
    expect((await run('SELECT amount::text AS amount FROM payroll_paid_amounts')).rows).toEqual([{ amount: '100000.00' }]);
    await run('DELETE FROM payroll_1c_payout_documents WHERE id = $1', [id]);
  });

  it('перенос строки в другой месяц (367): месяц строки — в истории, «Выплатах на карту», «Своде», видимости и списке месяцев', async () => {
    const id = await insertDoc({ guid: GUID_M, number: '0000-000091', lines: [{ name: IVANOV.name, amount: '43500', employeeId: 1 }] });
    const card = async (month: string) => (await run(
      `SELECT card.card_payouts_raw AS raw FROM (SELECT 1 AS employee_id) page ${cardPayoutsJoinSql('$1')}`, [[month]],
    )).rows[0].raw as Array<{ method: string; amount: string }> | null;
    const visible = async (month: string) => (await run(
      `SELECT ${payrollDismissedInMonthsSql('e', '$1')} AS ok FROM employees e WHERE e.id = 1`, [[month]],
    )).rows[0].ok as boolean;
    expect(await card('2026-09-01')).toEqual([{ method: 'Увольнения', amount: '43500.00' }]);
    expect(await card('2026-08-01')).toBeNull();
    expect(await visible('2026-08-01')).toBe(false);

    await run(`UPDATE payroll_1c_payout_lines SET period_month = '2026-08-01', period_month_reason = 'тест: за август'
                WHERE document_id = $1`, [id]);
    await expect(run(`UPDATE payroll_1c_payout_lines SET period_month_reason = NULL WHERE document_id = $1`, [id]))
      .rejects.toThrow(/period_month_check/);
    await expect(run(`UPDATE payroll_1c_payout_lines SET period_month = '2026-08-15' WHERE document_id = $1`, [id]))
      .rejects.toThrow(/period_month_check/);

    expect(await listEmployeePayouts1c(1, '2026-08', '2026-08')).toEqual([
      expect.objectContaining({ month: '2026-08', doc_number: '0000-000091', amount: '43500.00' }),
    ]);
    expect(await listEmployeePayouts1c(1, '2026-09', '2026-09')).toEqual([]);
    expect(await card('2026-08-01')).toEqual([{ method: 'Увольнения', amount: '43500.00' }]);
    expect(await card('2026-09-01')).toBeNull();
    expect(await loadPayouts(['2026-08'])).toEqual([{ employee_id: 1, month: '2026-08', amount: '43500.00' }]);
    expect(await visible('2026-08-01')).toBe(true);
    expect(await visible('2026-07-01')).toBe(false);

    // Окно ведомостей сотрудника (клик по ячейке) = ячейка «Выплаты на карту (1С)» за те же месяцы.
    const cents = (rows: Array<{ amount: string }> | null) => (rows ?? []).reduce((acc, row) => acc + Math.round(Number(row.amount) * 100), 0);
    const cellCents = cents((await run(
      `SELECT card.card_payouts_raw AS raw FROM (SELECT 1 AS employee_id) page ${cardPayoutsJoinSql('$1')}`,
      [['2026-08-01', '2026-09-01']],
    )).rows[0].raw);
    expect(cents(await listEmployeePayouts1c(1, '2026-08', '2026-09'))).toBe(cellCents);
    expect(cellCents).toBe(4_350_000);

    // Список месяцев «Расчётов» — только штат (работающий 2): его строка, перенесённая в июль.
    await run(`UPDATE payroll_1c_payout_lines SET employee_id = 2, period_month = '2026-07-01' WHERE document_id = $1`, [id]);
    expect(await listPayouts1cMonths({ contractorRootId: CONTRACTORS, departmentIds: null })).toContain('2026-07');
    await run('DELETE FROM payroll_1c_payout_documents WHERE id = $1', [id]);
  });

  it('правка строки: сотрудник — только допустимый в месяце строки, месяц, сумма и итог, повтор, ревизия, журнал', async () => {
    const id = await insertDoc({ guid: GUID_E, number: '0000-000095', lines: [
      { name: SIDOROV.name, amount: '31818.18', employeeId: null }, { name: IVANOV.name, amount: '43500', employeeId: 1 },
    ] });
    const line = { full_name_1c: SIDOROV.name, employee_id: 2 as number | null, month: '2026-09', amount: '31818.18', basis: null };
    const edit = (fields: Partial<typeof line>, expectedRevision: number, lineNo = 1) => editPayoutLine({
      documentId: id, lineNo, expectedRevision, fields: { ...line, ...fields }, userId: USER,
    });

    // Подрядчик в месяце строки (4 в сентябре по табелю) — 400, ничего не записано.
    expect(await editError(edit({ employee_id: 4 }, 1))).toMatch(/^400: .* в подрядной организации/);
    expect(await editError(edit({ employee_id: 999 }, 1))).toBe('400: Сотрудник не найден');
    expect(await docRow(id)).toMatchObject({ revision: 1 });

    // Выбран сотрудник — confirmed «выбран в „Ведомостях 1С“».
    expect(await edit({}, 1)).toEqual({ action: 'edited', revision: 2, changes: ['сотрудник ФОТ'], warnings: [] });
    expect((await lineRows(id))[0]).toMatchObject({ employee_id: 2, resolution: 'confirmed', resolution_reason: 'выбран в «Ведомостях 1С»' });
    // Повтор тех же значений — без записи, даже со старой ревизией (двойной клик, повтор после обрыва).
    expect(await edit({}, 1)).toEqual({ action: 'unchanged', revision: 2, changes: [], warnings: [] });
    // Другое значение со старой ревизией — 409.
    expect(await editError(edit({ amount: '100' }, 1))).toMatch(/^409: Ведомость изменилась/);

    // Сумма и месяц: итог ведомости на ту же разницу, перенос строки с причиной; месяц ведомости — без переноса.
    expect(await edit({ amount: '31818.20', month: '2026-08', basis: '  за август  ' }, 2))
      .toMatchObject({ action: 'edited', revision: 3, changes: ['месяц', 'сумма', 'основание'] });
    expect((await lineRows(id))[0]).toMatchObject({
      amount: '31818.20', period_month: '2026-08-01', period_month_reason: 'месяц изменён в «Ведомостях 1С»', basis: 'за август',
    });
    expect(await docRow(id)).toMatchObject({ total: '75318.20', updated_by: USER });
    expect(await linesSum(id)).toBe('75318.20');
    expect(await edit({ amount: '31818.20', month: '2026-09', basis: 'за август' }, 3)).toMatchObject({ changes: ['месяц'] });
    expect((await lineRows(id))[0]).toMatchObject({ period_month: null, period_month_reason: null });

    // Без сотрудника — unmatched.
    expect(await edit({ employee_id: null, amount: '31818.20', basis: 'за август' }, 4)).toMatchObject({ changes: ['сотрудник ФОТ'] });
    expect((await lineRows(id))[0]).toMatchObject({ employee_id: null, resolution: 'unmatched' });

    // Нет такой строки — 404.
    expect(await editError(edit({}, 5, 77))).toMatch(/^404: /);

    // Журнал: каждая правка — edit от пользователя с одной прежней строкой.
    expect(await journal(id)).toEqual(Array.from({ length: 4 }, (_, index) => ({
      action: 'edit', revision_before: index + 1, revision_after: index + 2, source_format: 'manual', file_name: 'Ведомости 1С',
      imported_by: USER, previous_lines: 1, has_header: true,
    })));

    // Двойная отправка одной правки — одна запись, вторая «без изменений».
    const results = await Promise.all([edit({ employee_id: 2, amount: '31818.20', basis: 'за август' }, 5),
      edit({ employee_id: 2, amount: '31818.20', basis: 'за август' }, 5)]);
    expect(results.map(result => result.action).sort()).toEqual(['edited', 'unchanged']);
    expect((await docRow(id)).revision).toBe(6);
  });

  it('правка шапки: период, строки «перенесены в новый период» — без переноса; дубль номера — 409; повтор — без записи', async () => {
    const id = await insertDoc({ guid: GUID_H, number: '0000-000096', lines: [
      { name: IVANOV.name, amount: '100', employeeId: 1, periodMonth: '2026-08-01' }, { name: SIDOROV.name, amount: '50', employeeId: 2 },
    ] });
    await insertDoc({ guid: GUID_H2, number: '0000-000097', lines: [{ name: IVANOV.name, amount: '10', employeeId: 1 }] });
    const header = {
      doc_date: '2026-10-09', doc_number: '0000-000096', organization_inn: '7736255508', period_month: '2026-08',
      payment_method: 'Увольнения', comment: null as string | null,
    };
    const edit = (fields: Partial<typeof header>, expectedRevision: number) => editPayoutHeader({
      documentId: id, expectedRevision, fields: { ...header, ...fields }, userId: USER,
    });
    expect(await edit({ period_month: '2026-09' }, 1)).toMatchObject({ action: 'unchanged', revision: 1 });
    expect(await edit({ comment: '  Исправлено  ', payment_method: ' Увольнения ' }, 1)).toMatchObject({ action: 'edited', changes: ['период', 'комментарий'] });
    expect(await docRow(id)).toMatchObject({ period: '2026-08-01', comment: 'Исправлено', total: '150.00', revision: 2 });
    // Строка, перенесённая в август, теперь «как у ведомости»; вторая (без переноса) ушла в август вместе с ведомостью.
    expect((await lineRows(id)).map(row => row.period_month)).toEqual([null, null]);
    expect(await loadPayouts(['2026-08'])).toEqual(expect.arrayContaining([
      { employee_id: 1, month: '2026-08', amount: '100.00' }, { employee_id: 2, month: '2026-08', amount: '50.00' },
    ]));
    expect((await journal(id)).at(-1)).toMatchObject({ action: 'edit', previous_lines: 1, has_header: true });

    expect(await editError(edit({ doc_number: '0000-000097', comment: 'Исправлено' }, 2)))
      .toBe('409: Ведомость № 0000-000097 от 09.10.2026 этой организации уже есть');
    expect(await edit({ doc_number: '0000-000098', organization_inn: '7705794997', comment: 'Исправлено' }, 2))
      .toMatchObject({ action: 'edited', revision: 3, changes: ['номер', 'организация'] });
  });

  it('«Добавить» сотрудника: 0,00 в конце, +X ему и −X другому — итог прежний; повтор, запреты, «Удалить»', async () => {
    const id = await insertDoc({ guid: '11111111-2222-3333-4444-888888888888', number: '0000-000099', lines: [
      { name: SIDOROV.name, amount: '300', employeeId: 2 }, { name: IVANOV.name, amount: '50', employeeId: null },
    ] });
    const add = (employeeId: number, expectedRevision: number) => addPayoutLine({ documentId: id, expectedRevision, employeeId, userId: USER });
    const edit = (lineNo: number, fields: { full_name_1c: string; employee_id: number | null; amount: string; month?: string }, expectedRevision: number) => (
      editPayoutLine({ documentId: id, lineNo, expectedRevision, fields: { month: '2026-09', basis: null, ...fields }, userId: USER })
    );
    const remove = (lineNo: number, expectedRevision: number) => deletePayoutLine({ documentId: id, lineNo, expectedRevision, userId: USER });

    // Добавлен — последняя строка с суммой 0, итог прежний; ФИО — сотрудника ФОТ.
    expect(await add(3, 1)).toEqual({ action: 'edited', revision: 2, changes: ['добавлен сотрудник'], warnings: [], line_no: 3 });
    expect((await lineRows(id))[2]).toMatchObject({
      line_no: 3, employee_id: 3, resolution: 'added', resolution_reason: 'добавлен в «Ведомостях 1С»', amount: '0.00', period_month: null,
      full_name_1c: 'Сидоров  Сидор сидорович',
    });
    expect(await docRow(id)).toMatchObject({ revision: 2, total: '350.00' });
    // Повтор (двойной клик, обрыв) — без второй строки; уже есть в ведомости, подрядчик в месяце — 400.
    expect(await add(3, 1)).toEqual({ action: 'unchanged', revision: 2, changes: [], warnings: [], line_no: 3 });
    expect(await editError(add(3, 2))).toBe('400: Этот сотрудник уже есть в ведомости (строка 3) — внесите сумму в его строку');
    expect(await editError(add(2, 2))).toMatch(/^400: .*\(строка 1\)/);
    expect(await editError(add(4, 2))).toMatch(/^400: .* в подрядной организации/);
    expect(await editError(add(1, 1))).toMatch(/^409: Ведомость изменилась/);
    expect((await lineRows(id)).length).toBe(3);

    // +100 добавленному, −100 у другого — итог прежний, Σ строк = итог; «Выплаты на карту» и «Свод» — по строкам.
    expect(await edit(3, { full_name_1c: 'что угодно', employee_id: 3, amount: '100' }, 2)).toMatchObject({ action: 'edited', revision: 3, changes: ['сумма'] });
    expect(await docRow(id)).toMatchObject({ total: '450.00' });
    expect(await edit(1, { full_name_1c: SIDOROV.name, employee_id: 2, amount: '200' }, 3)).toMatchObject({ action: 'edited', revision: 4 });
    expect(await docRow(id)).toMatchObject({ total: '350.00' });
    expect(await linesSum(id)).toBe('350.00');
    const sumOf = (rows: Awaited<ReturnType<typeof listEmployeePayouts1c>>) => rows
      .filter(row => row.document_id === id).reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);
    expect(sumOf(await listEmployeePayouts1c(3, '2026-09', '2026-09'))).toBe(10_000);
    expect(sumOf(await listEmployeePayouts1c(2, '2026-09', '2026-09'))).toBe(20_000);
    expect(await loadPayouts(['2026-09'])).toEqual(expect.arrayContaining([{ employee_id: 3, month: '2026-09', amount: '100.00' }]));

    // Добавленный: 0 можно, без сотрудника — нет, сменить на того, кто уже есть, — нет; ФИО — нового сотрудника.
    expect(await editError(edit(3, { full_name_1c: 'x', employee_id: null, amount: '100' }, 4))).toMatch(/^400: .*удалите её/);
    expect(await editError(edit(3, { full_name_1c: 'x', employee_id: 2, amount: '100' }, 4))).toMatch(/^400: .*\(строка 1\)/);
    expect(await editError(edit(1, { full_name_1c: SIDOROV.name, employee_id: 2, amount: '0' }, 4))).toBe('400: Сумма должна быть больше нуля');
    expect(await edit(3, { full_name_1c: 'x', employee_id: 1, amount: '0' }, 4)).toMatchObject({ action: 'edited', revision: 5 });
    expect((await lineRows(id))[2]).toMatchObject({ employee_id: 1, resolution: 'added', amount: '0.00', full_name_1c: IVANOV.name });
    expect(await edit(3, { full_name_1c: 'x', employee_id: 3, amount: '100' }, 5)).toMatchObject({ action: 'edited', revision: 6 });

    // Смена периода ведомости — добавленный переходит вместе с ней (месяц «как у ведомости»).
    expect(await editPayoutHeader({ documentId: id, expectedRevision: 6, userId: USER, fields: {
      doc_date: '2026-10-09', doc_number: '0000-000099', organization_inn: '7736255508', period_month: '2026-08',
      payment_method: 'Увольнения', comment: null,
    } })).toMatchObject({ action: 'edited', revision: 7, changes: ['период'] });
    expect(await loadPayouts(['2026-08'])).toEqual(expect.arrayContaining([{ employee_id: 3, month: '2026-08', amount: '100.00' }]));

    // «Удалить»: строку 1С — нет; добавленного — итог меньше на его сумму; повтор — «без изменений», не 404.
    expect(await editError(remove(1, 7))).toMatch(/^400: Удалить можно только сотрудника, добавленного в ФОТ/);
    expect(await remove(3, 7)).toMatchObject({ action: 'edited', revision: 8, changes: ['удалён добавленный сотрудник'] });
    expect(await remove(3, 7)).toMatchObject({ action: 'unchanged', revision: 8 });
    expect(await editError(remove(3, 8))).toMatch(/^404: /);
    expect(await docRow(id)).toMatchObject({ total: '250.00' });
    expect(await linesSum(id)).toBe('250.00');
    expect((await journal(id)).map(row => [row.action, row.previous_lines])).toEqual([
      ['edit', 0], ['edit', 1], ['edit', 1], ['edit', 1], ['edit', 1], ['edit', 0], ['edit', 1],
    ]);

    // «ЗП к выплате» — без «Добавить».
    await run(`UPDATE payroll_1c_payout_documents SET origin = 'to_pay' WHERE id = $1`, [id]);
    expect(await editError(add(3, 8))).toBe('400: В «ЗП к выплате» сотрудников не добавляют');
    await run('DELETE FROM payroll_1c_payout_documents WHERE id = $1', [id]);
  });

  it('поиск сотрудников для строки: по ФИО (ё, регистр, пробелы), с уволенными, подрядчик в месяце — нельзя выбрать', async () => {
    expect(await searchPayoutEmployees('и', '2026-09')).toEqual([]);
    const ivanovs = await searchPayoutEmployees('ИВАНОВ  иван', '2026-09');
    expect(ivanovs.map(row => [row.id, row.dismissed, row.eligible])).toEqual([[4, false, false], [1, true, true]]);
    const sidorovs = await searchPayoutEmployees('сидоров сидор', '2026-09');
    expect(sidorovs.map(row => row.id).sort()).toEqual([2, 3]);
    expect(await searchPayoutEmployees('100%_', '2026-09')).toEqual([]);
  });
});
