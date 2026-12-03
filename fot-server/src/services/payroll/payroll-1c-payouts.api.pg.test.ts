import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Ведомости выплаты по API на настоящем PostgreSQL (миграции 328, 366, 367, 379 и повтор 379): новая → повтор →
// конфликт версии → замена → старая версия → отмена (шапка и журнал целы) → повтор отмены → возврат новой версией;
// надгробие неизвестного ГУИДа; ведомость из файла — «уже загружена», конфликт денег, отмена не своей; триггер против
// правки ведомости API в обход API; dry-run и запись без версии; откат выгрузки; «занято»; журнал ведомостей и окно
// сотрудника (одна ведомость — одна строка); ведомость из файла → под API (решения ФОТ, отмена, возврат, откат);
// «ЗП к выплате» снимается и возвращается; правка в «Ведомостях 1С» (388) и версии из 1С. Сотрудники строк замоканы
// (resolvePayoutApiLines — свой тест). Журнал приёма и «Сверка с 1С» (395): что прислала 1С и что ответил ФОТ, та же
// версия с новыми ID_FOT, «Снять — нет в 1С» и возврат. Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД.

const PG_URL = process.env.FOT_TEST_PG_URL;
const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 5 }) : null;
  return {
    getPool: () => pg.pool,
    query: async (sql: string, params?: readonly unknown[]) => (await pg.pool!.query(sql, params as unknown[])).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await pg.pool!.query(sql, params as unknown[])).rows[0] ?? null,
  };
});

// Правка сотрудника строки проверяет его допустимость в месяце — здесь все допустимы (сама проверка — payroll-1c-payouts.pg.test.ts).
vi.mock('./payroll-1c-payouts.matching.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./payroll-1c-payouts.matching.js')>()),
  loadPayoutEligibility: vi.fn(async (ids: number[]) => new Map(ids.map(id => [id, {
    id, full_name: `Сотрудник ${id}`, employment_status: 'active', hire_date: null, dismissal_date: null, org_department_id: null,
    eligible: true, department: null, departmentNames: [], workedInMonth: true,
  }]))),
}));

vi.mock('./payroll-1c-payouts.api-lines.js', () => ({
  resolvePayoutApiLines: vi.fn(async (doc: { lines: Array<{ lineKey: string; idFot: number | null }> }) => doc.lines.map(line => (
    line.idFot !== null
      ? { lineKey: line.lineKey, employeeId: line.idFot, resolution: 'auto_id_fot', reason: 'API 1С: по ID_FOT', warning: null }
      : { lineKey: line.lineKey, employeeId: null, resolution: 'unmatched', reason: 'API 1С: нет в ФОТ — без сотрудника', warning: null }
  ))),
}));

import { applyPayoutsApi, cancelPayoutsApi, PayoutApiError } from './payroll-1c-payouts.api.service.js';
import { addPayoutLine, editPayoutHeader, editPayoutLine } from './payroll-1c-payouts.edit.js';
import { rollbackPayoutApiBatch } from './payroll-1c-payouts.api-rollback.js';
import { removePayoutMissingIn1c } from './payroll-1c-payouts.api-missing.js';
import { reconcilePayoutMonth } from './payroll-1c-payouts.api-reconcile.js';
import { getPayoutJournalDoc, listPayoutJournal } from './payroll-1c-payouts.journal.js';
import { parsePayout1cApiXml } from './payroll-1c-payouts.month-xml.js';
import { listEmployeePayouts1c } from './payroll-1c-payouts.service.js';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../../docs/migrations/${name}`, import.meta.url)), 'utf8');
const sql = async (text: string, params: unknown[] = []) => (await pg.pool!.query(text, params)).rows;
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const G3 = '33333333-3333-4333-8333-333333333333';
const HASH = 'a'.repeat(64);

interface ILine { name: string; amount: string; idFot?: number; basis?: string }
const xmlDoc = (input: { guid: string; version?: number; number?: string; method?: string; month?: number; comment?: string; lines: ILine[] }) => {
  const total = input.lines.reduce((sum, line) => sum + Math.round(Number(line.amount) * 100), 0) / 100;
  return `<документ><имя_док>ВедомостьНаВыплатуЗарплатыВБанк</имя_док><организация_инн>7736255508</организация_инн>
    <организация_имя>ООО "СУ-10"</организация_имя><Док_Гуид>${input.guid}</Док_Гуид>
    ${input.version === undefined ? '' : `<Док_Версия>${input.version}</Док_Версия>`}
    <Док_Номер>${input.number ?? '0000-003001'}</Док_Номер><Док_Дата><Год>2026</Год><Мес>11</Мес><День>20</День></Док_Дата>
    <ПериодРегистрации><Год>2026</Год><Мес>${input.month ?? 11}</Мес><День>1</День></ПериодРегистрации>
    <СпособВыплаты>${input.method ?? 'Аванс'}</СпособВыплаты><СуммаПоДокументу>${total.toFixed(2)}</СуммаПоДокументу>
    ${input.comment ? `<Комментарий>${input.comment}</Комментарий>` : ''}
    <Зарплата>${input.lines.map(line => `<расшифровка><ФизЛицо><наименование>${line.name}</наименование>
      ${line.idFot ? `<ID_FOT>${line.idFot}</ID_FOT>` : ''}</ФизЛицо><КВыплате>${line.amount}</КВыплате>
      ${line.basis ? `<Основание>${line.basis}</Основание>` : ''}</расшифровка>`).join('')}</Зарплата></документ>`;
};
const xml = (...docs: string[]) => `<?xml version="1.0" encoding="UTF-8"?><зп_документы_31><имя>ЗарплатаКВыплате_из_ЗУП_Предст_31_В_ЗУП_УПР</имя>
  <версия>1.0</версия><ЗарплатаКВыплатеОрганизаций>${docs.join('')}</ЗарплатаКВыплатеОрганизаций></зп_документы_31>`;
const post = (body: string, dryRun = false) => applyPayoutsApi({ xml: body, keyId: null, dryRun });
const cancel = (items: Array<{ guid: string; version: number }>) => cancelPayoutsApi({ items, keyId: null, bodySha: HASH });
const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return 'ok';
  } catch (err) {
    return err instanceof PayoutApiError ? err.code : `other: ${err instanceof Error ? err.message : String(err)}`;
  }
};
const lines = async (guid: string) => sql(
  `SELECT l.full_name_1c, l.amount::text AS amount, l.employee_id, l.resolution, l.basis, l.id_fot_1c
     FROM payroll_1c_payout_lines l JOIN payroll_1c_payout_documents d ON d.id = l.document_id
    WHERE d.doc_guid = $1::uuid ORDER BY l.line_no`, [guid]);
const state = async (guid: string) => (await sql(
  'SELECT version::int AS version, state, document_id IS NOT NULL AS has_doc FROM payroll_1c_payout_api_states WHERE doc_guid = $1::uuid', [guid]))[0];
const journal = async (guid: string) => (await sql(
  `SELECT i.action FROM payroll_1c_payout_imports i JOIN payroll_1c_payout_documents d ON d.id = i.document_id
    WHERE d.doc_guid = $1::uuid ORDER BY i.id`, [guid])).map(row => row.action);

const V1 = xmlDoc({ guid: G1, version: 1, comment: 'Аванс за ноябрь', lines: [{ name: 'Иванов Иван', amount: '1000.00', idFot: 1, basis: 'аванс' }, { name: 'Пётр Неизвестный', amount: '500.00' }] });

describe.skipIf(!PG_URL)('payroll-1c-payouts.api — PostgreSQL', () => {
  beforeAll(async () => {
    await sql(`DROP TABLE IF EXISTS payroll_1c_payout_api_receipts, payroll_1c_payout_api_states, payroll_1c_payout_api_batches, payroll_1c_payout_imports,
                 payroll_1c_payout_lines, payroll_1c_payout_documents, employee_hr_profiles, employees, user_profiles,
                 data_api_keys, schema_migrations CASCADE`);
    await sql('CREATE TABLE employees (id int PRIMARY KEY)');
    await sql('CREATE TABLE user_profiles (id uuid PRIMARY KEY)');
    await sql('CREATE TABLE data_api_keys (id uuid PRIMARY KEY)');
    await sql('CREATE TABLE employee_hr_profiles (employee_id int PRIMARY KEY, passdesk_id_all uuid)');
    await sql('INSERT INTO employees VALUES (1), (2)');
    for (const name of ['328_payroll_1c_payouts.sql', '366_payroll_1c_payouts_sm_inn.sql', '367_payroll_payouts_brigade_sheet.sql',
      '379_payroll_1c_payouts_api.sql', '379_payroll_1c_payouts_api.sql', '388_payroll_1c_payouts_manual_edit.sql',
      '389_payroll_1c_payout_lines_added.sql', '395_payroll_1c_payout_api_receipts.sql', '395_payroll_1c_payout_api_receipts.sql']) {
      await sql(read(name));
    }
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('версии, замена, отмена и возврат, надгробие, откат', async () => {
    // Новая.
    const [created] = await post(xml(V1));
    expect(created).toMatchObject({ action: 'new', version: 1, lines: 2, lines_matched: 1, lines_unmatched: 1, period_month: '2026-11' });
    expect(created.unmatched).toEqual([{ full_name: 'Пётр Неизвестный', amount: '500.00', reason: 'API 1С: нет в ФОТ — без сотрудника' }]);
    expect(await lines(G1)).toEqual([
      { full_name_1c: 'Иванов Иван', amount: '1000.00', employee_id: 1, resolution: 'auto_id_fot', basis: 'аванс', id_fot_1c: 1 },
      { full_name_1c: 'Пётр Неизвестный', amount: '500.00', employee_id: null, resolution: 'unmatched', basis: null, id_fot_1c: null },
    ]);
    expect((await sql('SELECT origin, comment FROM payroll_1c_payout_documents WHERE doc_guid = $1::uuid', [G1]))[0])
      .toEqual({ origin: 'api', comment: 'Аванс за ноябрь' });
    expect(await state(G1)).toEqual({ version: 1, state: 'active', has_doc: true });

    // Повтор той же версии — без изменений; та же версия с другим содержимым — конфликт, ничего не записано.
    expect((await post(xml(V1)))[0].action).toBe('unchanged');
    const changedSameVersion = xmlDoc({ guid: G1, version: 1, lines: [{ name: 'Иванов Иван', amount: '1100.00', idFot: 1 }] });
    expect(await codeOf(post(xml(changedSameVersion)))).toBe('revision_conflict');
    expect(await journal(G1)).toEqual(['new']);

    // Новая версия — замена; старая после неё — stale.
    const V2 = xmlDoc({ guid: G1, version: 2, lines: [{ name: 'Иванов Иван', amount: '1200.00', idFot: 1 }] });
    expect((await post(xml(V2)))[0].action).toBe('replace');
    expect((await post(xml(V1)))[0].action).toBe('stale');
    expect((await lines(G1)).map(line => line.amount)).toEqual(['1200.00']);
    expect(await journal(G1)).toEqual(['new', 'replace']);

    // Отмена версии 3: строки убраны, шапка и журнал целы; повтор — unchanged; старая — stale; проведение v3 — stale.
    expect(await cancel([{ guid: G1, version: 3 }])).toEqual([{ index: 0, guid: G1, version: 3, action: 'cancelled', found: true, warnings: [] }]);
    expect(await lines(G1)).toEqual([]);
    expect(await state(G1)).toEqual({ version: 3, state: 'cancelled', has_doc: true });
    expect(await journal(G1)).toEqual(['new', 'replace', 'cancel']);
    expect((await cancel([{ guid: G1, version: 3 }]))[0].action).toBe('unchanged');
    expect((await cancel([{ guid: G1, version: 2 }]))[0].action).toBe('stale');
    expect((await post(xml(xmlDoc({ guid: G1, version: 3, lines: [{ name: 'Иванов Иван', amount: '1200.00', idFot: 1 }] }))))[0].action).toBe('stale');

    // Проведение версии 4 — ведомость возвращается.
    const V4 = xmlDoc({ guid: G1, version: 4, lines: [{ name: 'Иванов Иван', amount: '1300.00', idFot: 1 }] });
    expect((await post(xml(V4)))[0].action).toBe('restore');
    expect((await lines(G1)).map(line => line.amount)).toEqual(['1300.00']);

    // Откат последней выгрузки (restore v4) возвращает отменённое состояние; повторный откат — отказ.
    const [lastBatch] = await sql(`SELECT batch_id::text AS id FROM payroll_1c_payout_api_batches ORDER BY received_at DESC, batch_id LIMIT 1`);
    const checked = await rollbackPayoutApiBatch({ batchId: lastBatch.id, by: 'Тест', apply: false });
    expect(checked.applied).toBe(false);
    expect((await lines(G1)).map(line => line.amount)).toEqual(['1300.00']);
    await rollbackPayoutApiBatch({ batchId: lastBatch.id, by: 'Тест', apply: true });
    expect(await lines(G1)).toEqual([]);
    expect(await state(G1)).toEqual({ version: 3, state: 'cancelled', has_doc: true });
    await expect(rollbackPayoutApiBatch({ batchId: lastBatch.id, by: 'Тест', apply: true })).rejects.toThrow('уже откатана');
    // Откат первой выгрузки после изменений — отказ целиком.
    const [firstBatch] = await sql(`SELECT b.batch_id::text AS id FROM payroll_1c_payout_api_batches b
                                     WHERE b.changes @> '[{"action": "new"}]' ORDER BY received_at LIMIT 1`);
    await expect(rollbackPayoutApiBatch({ batchId: firstBatch.id, by: 'Тест', apply: true })).rejects.toThrow('Откат невозможен');

    // Надгробие: отмена неизвестного ГУИДа, поздняя старая версия не оживляет, новая — создаёт; откат новой — удаляет.
    expect((await cancel([{ guid: G2, version: 5 }]))[0]).toMatchObject({ action: 'cancelled', found: false });
    expect(await state(G2)).toEqual({ version: 5, state: 'cancelled', has_doc: false });
    const G2doc = (version: number) => xmlDoc({ guid: G2, version, number: '0000-003002', lines: [{ name: 'Иванов Иван', amount: '10.00', idFot: 1 }] });
    expect((await post(xml(G2doc(4))))[0].action).toBe('stale');
    expect((await post(xml(G2doc(6))))[0].action).toBe('new');
    const [g2Batch] = await sql(`SELECT batch_id::text AS id FROM payroll_1c_payout_api_batches ORDER BY received_at DESC, batch_id LIMIT 1`);
    await rollbackPayoutApiBatch({ batchId: g2Batch.id, by: 'Тест', apply: true });
    expect(await sql('SELECT id FROM payroll_1c_payout_documents WHERE doc_guid = $1::uuid', [G2])).toEqual([]);
    expect(await state(G2)).toEqual({ version: 5, state: 'cancelled', has_doc: false });
  });

  it('владение, триггер, dry-run, версия обязательна, «занято»', async () => {
    // Ведомость бригады с тем же номером и датой: те же деньги — «уже загружена», другие — конфликт, отмена — не своей.
    await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                 organization_inn, total_amount, content_hash, revision, origin, source)
               VALUES ($1::uuid, '0000-009001', '2026-11-20', '2026-10-01', 'Премии', '7736255508', 300, $2, 1, 'brigade_sheet', 'brigade_sheet')`, [G3, HASH]);
    const same = xmlDoc({ guid: G3, version: 1, number: '0000-009001', method: 'Премии', lines: [{ name: 'Иванов Иван', amount: '300.00', idFot: 1 }] });
    const [loaded] = await post(xml(same));
    expect(loaded.action).toBe('already_loaded');
    expect(loaded.differences).toEqual(['месяц: в ФОТ 2026-10, из 1С 2026-11', 'строк: в ФОТ 0, из 1С 1']);
    const other = xmlDoc({ guid: G3, version: 2, number: '0000-009001', method: 'Премии', lines: [{ name: 'Иванов Иван', amount: '301.00', idFot: 1 }] });
    expect(await codeOf(post(xml(other)))).toBe('duplicate_conflict');
    expect(await codeOf(cancel([{ guid: G3, version: 9 }]))).toBe('not_api_owned');
    // Та же ведомость, загруженная в ФОТ под другим ГУИДом: отмена по ГУИДу 1С её не находит — found: false, суммы на месте.
    const otherGuid = '77777777-7777-4777-8777-777777777777';
    expect((await cancel([{ guid: otherGuid, version: 1 }]))[0]).toMatchObject({ action: 'cancelled', found: false });
    expect((await sql('SELECT total_amount::text AS total FROM payroll_1c_payout_documents WHERE doc_guid = $1::uuid', [G3]))[0])
      .toEqual({ total: '300.00' });

    // Ведомость из API в обход API не меняется (кнопка, скрипт, ручной SQL).
    await expect(sql(`UPDATE payroll_1c_payout_documents SET comment = 'x' WHERE doc_guid = $1::uuid`, [G1]))
      .rejects.toThrow('пришла из 1С по API');

    // dry-run ничего не пишет; без версии — только dry-run.
    const fresh = xmlDoc({ guid: '44444444-4444-4444-8444-444444444444', number: '0000-003004', lines: [{ name: 'Иванов Иван', amount: '50.00', idFot: 2 }] });
    expect(await codeOf(post(xml(fresh)))).toBe('version_required');
    const before = (await sql('SELECT count(*)::int AS n FROM payroll_1c_payout_documents'))[0].n;
    expect((await post(xml(fresh), true))[0].action).toBe('new');
    expect((await sql('SELECT count(*)::int AS n FROM payroll_1c_payout_documents'))[0].n).toBe(before);

    // Ведомость под блокировкой (кнопка грузит ту же) — 409 busy.
    const holder = await pg.pool!.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`payroll_1c_payout:${G1}`]);
      expect(await codeOf(post(xml(xmlDoc({ guid: G1, version: 7, lines: [{ name: 'Иванов Иван', amount: '1.00', idFot: 1 }] }))))).toBe('busy');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });
  it('журнал: месяцы, отменённая, ФИО строк, состав; окно сотрудника — ведомость одной строкой', async () => {
    await sql('ALTER TABLE employees ADD COLUMN IF NOT EXISTS full_name text');
    await sql(`UPDATE employees SET full_name = CASE id WHEN 1 THEN 'Иванов Иван Иванович' ELSE 'Петров Пётр' END`);
    const G5 = '55555555-5555-4555-8555-555555555555';
    const G6 = '66666666-6666-4666-8666-666666666666';
    await post(xml(
      xmlDoc({ guid: G5, version: 1, number: '0000-005001', method: 'Премии', month: 12, comment: 'Премия за ноябрь', lines: [
        { name: 'Иванов Иван', amount: '100.00', idFot: 1, basis: 'премия A' },
        { name: 'Иванов Иван', amount: '50.00', idFot: 1, basis: 'премия B' },
        { name: 'Неизвестный Н', amount: '30.00' },
      ] }),
      xmlDoc({ guid: G6, version: 1, number: '0000-005002', method: 'Отпуска', month: 12, lines: [{ name: 'Петров Пётр', amount: '200.00', idFot: 2 }] }),
    ));
    await cancel([{ guid: G6, version: 2 }]);

    const docs = await listPayoutJournal(['2026-12']);
    expect(docs.map(doc => [doc.doc_number, doc.state])).toEqual([['0000-005002', 'cancelled'], ['0000-005001', 'active']]);
    expect(docs[0]).toMatchObject({ total_amount: '200.00', lines: 0, lines_amount: '0', payment_method: 'Отпуска', version: '2', names: '', revision: 2 });
    expect(docs[1]).toMatchObject({
      period_month: '2026-12', organization_inn: '7736255508', total_amount: '180.00', lines_amount: '180.00', lines: 3,
      employees: 1, unmatched_lines: 1, unmatched_amount: '30.00', comment: 'Премия за ноябрь', origin: 'api', version: '1', revision: 1,
    });
    // ФИО строк для поиска на экране: из 1С и сотрудника ФОТ, без повторов.
    expect(docs[1].names.split(' · ').sort()).toEqual(['Иванов Иван', 'Иванов Иван Иванович', 'Неизвестный Н']);
    expect(await listPayoutJournal(['2026-01'])).toEqual([]);

    const card = await getPayoutJournalDoc(docs[1].id);
    expect(card?.lines.map(line => [line.full_name_1c, line.amount, line.employee_name, line.resolution, line.month, line.basis])).toEqual([
      ['Иванов Иван', '100.00', 'Иванов Иван Иванович', 'auto_id_fot', '2026-12', 'премия A'],
      ['Иванов Иван', '50.00', 'Иванов Иван Иванович', 'auto_id_fot', '2026-12', 'премия B'],
      ['Неизвестный Н', '30.00', null, 'unmatched', '2026-12', null],
    ]);
    expect(await getPayoutJournalDoc(999_999)).toBeNull();

    expect(await listEmployeePayouts1c(1, '2026-12', '2026-12')).toEqual([expect.objectContaining({
      month: '2026-12', document_id: docs[1].id, doc_number: '0000-005001', payment_method: 'Премии', amount: '150.00',
      organization_inn: '7736255508', origin: 'api', comment: 'Премия за ноябрь', basis: 'премия A; премия B',
    })]);
    expect(await listEmployeePayouts1c(2, '2026-12', '2026-12')).toEqual([]);
  });
  it('ведомость из файла → под API: решения ФОТ сохраняются, отмена и возврат, откат; по номеру — перенос ведомости в месяц ФОТ', async () => {
    const GF = '88888888-8888-4888-8888-888888888881';
    const docF = (version: number) => xmlDoc({ guid: GF, version, number: '0000-007001', method: 'Отпуска', comment: 'Отпуск', lines: [
      { name: 'Иванов Иван', amount: '100.00' }, { name: 'Пётр Петров', amount: '50.00', idFot: 1 },
    ] });
    const [keyIvanov, keyPetrov] = parsePayout1cApiXml(xml(docF(1)))[0].lines.map(line => line.lineKey);
    const [file] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                 organization_inn, total_amount, content_hash, revision, origin)
               VALUES ($1::uuid, '0000-007001', '2026-11-20', '2026-11-01', 'Отпуска', '7736255508', 150, $2, 1, 'file') RETURNING id`, [GF, HASH]);
    // Иванов — сотрудник 2 выбран в ФОТ вручную; Петров — без сотрудника, перенесён в октябрь.
    await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution,
                 resolution_reason, period_month, period_month_reason)
               VALUES ($1, 1, $2, 'Иванов Иван', 100, 2, 'confirmed', 'выбран вручную', NULL, NULL),
                      ($1, 2, $3, 'Пётр Петров', 50, NULL, 'unmatched', 'нет в ФОТ', '2026-10-01', 'тест: за октябрь')`,
      [file.id, keyIvanov, keyPetrov]);
    const linesF = async () => sql(`SELECT l.full_name_1c, l.employee_id, l.resolution, l.period_month::text AS period_month
                                      FROM payroll_1c_payout_lines l WHERE l.document_id = $1 ORDER BY l.line_no`, [file.id]);
    const expected = [
      { full_name_1c: 'Иванов Иван', employee_id: 2, resolution: 'confirmed', period_month: null },
      { full_name_1c: 'Пётр Петров', employee_id: 1, resolution: 'auto_id_fot', period_month: '2026-10-01' },
    ];

    // dry-run ничего не меняет, запись — adopted: строки из 1С, решения ФОТ на месте, шапка — под API.
    expect((await post(xml(docF(1)), true))[0].action).toBe('adopted');
    expect((await linesF())[0]).toMatchObject({ employee_id: 2, period_month: null });
    expect((await sql('SELECT origin FROM payroll_1c_payout_documents WHERE id = $1', [file.id]))[0].origin).toBe('file');
    const [adopted] = await post(xml(docF(1)));
    expect(adopted).toMatchObject({ action: 'adopted', lines_matched: 2, lines_unmatched: 0 });
    expect(await linesF()).toEqual(expected);
    expect((await sql('SELECT origin, comment FROM payroll_1c_payout_documents WHERE id = $1', [file.id]))[0]).toEqual({ origin: 'api', comment: 'Отпуск' });
    expect(await journal(GF)).toEqual(['adopt']);

    // Отмена из 1С и повторное проведение: решения ФОТ — из снимка отмены.
    await cancel([{ guid: GF, version: 2 }]);
    expect(await linesF()).toEqual([]);
    expect((await post(xml(docF(3))))[0].action).toBe('restore');
    expect(await linesF()).toEqual(expected);

    // По номеру под другим ГУИДом, ведомость перенесена в ФОТ в сентябрь (в 1С — ноябрь): ГУИД из 1С, строки — в сентябре.
    const GFILE = '88888888-8888-4888-8888-888888888882';
    const GAPI = '88888888-8888-4888-8888-888888888883';
    const [moved] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                 organization_inn, total_amount, content_hash, revision, origin)
               VALUES ($1::uuid, '0000-007002', '2026-11-20', '2026-09-01', 'Премии', '7736255508', 70, $2, 1, 'file') RETURNING id`, [GFILE, HASH]);
    await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution)
               VALUES ($1, 1, 'k-old', 'Иванов Иван', 70, 1, 'auto_id_all')`, [moved.id]);
    const [byNumber] = await post(xml(xmlDoc({ guid: GAPI, version: 1, number: '0000-007002', method: 'Премии', lines: [{ name: 'Иванов Иван', amount: '70.00', idFot: 1 }] })));
    expect(byNumber).toMatchObject({ action: 'adopted', differences: ['месяц: в ФОТ 2026-09, из 1С 2026-11'] });
    expect((await sql(`SELECT d.doc_guid::text AS guid, d.period_month::text AS period, l.period_month::text AS line_period, l.employee_id
                         FROM payroll_1c_payout_documents d JOIN payroll_1c_payout_lines l ON l.document_id = d.id WHERE d.id = $1`, [moved.id]))[0])
      .toEqual({ guid: GAPI, period: '2026-11-01', line_period: '2026-09-01', employee_id: 1 });

    // Откат этой выгрузки: прежние ГУИД, origin, месяц и строки; состояния API нет.
    const [batch] = await sql(`SELECT batch_id::text AS id FROM payroll_1c_payout_api_batches ORDER BY received_at DESC, batch_id LIMIT 1`);
    await rollbackPayoutApiBatch({ batchId: batch.id, by: 'Тест', apply: true });
    expect((await sql(`SELECT d.doc_guid::text AS guid, d.origin, d.period_month::text AS period, l.line_key, l.period_month AS line_period
                         FROM payroll_1c_payout_documents d JOIN payroll_1c_payout_lines l ON l.document_id = d.id WHERE d.id = $1`, [moved.id]))[0])
      .toEqual({ guid: GFILE, origin: 'file', period: '2026-09-01', line_key: 'k-old', line_period: null });
    expect(await state(GAPI)).toBeUndefined();
  });

  it('«ЗП к выплате»: снимается зарплатой или премией API, возвращается, когда их не осталось; dry-run и откат', async () => {
    const [toPay] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                 organization_inn, total_amount, content_hash, revision, origin)
               VALUES ('99999999-9999-4999-8999-999999999990', '0000000403', '2026-11-12', '2026-10-01', 'Зарплата за месяц',
                       '7736255508', 144980, $1, 1, 'to_pay') RETURNING id`, [HASH]);
    await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution, resolution_reason)
               VALUES ($1, 1, 'tp-1', 'Иванов Иван', 144880, 1, 'confirmed', 'ЗП к выплате 10.2026 (XML ЗУП2): по коду физлица 1С (id_all)'),
                      ($1, 2, 'tp-2', 'Петров Пётр', 100, 2, 'confirmed', 'ЗП к выплате 10.2026 (XML ЗУП2): по коду физлица 1С (id_all)')`, [toPay.id]);
    const toPayLines = async () => (await sql('SELECT employee_id, amount::text AS amount FROM payroll_1c_payout_lines WHERE document_id = $1 ORDER BY line_no', [toPay.id]));
    const GP = '99999999-9999-4999-8999-999999999991';
    const GS = '99999999-9999-4999-8999-999999999992';
    const premium = (version: number) => xmlDoc({ guid: GP, version, number: '0000-008001', month: 10, method: 'Премии', lines: [{ name: 'Иванов Иван', amount: '97030.00', idFot: 1 }] });
    const salary = (version: number) => xmlDoc({ guid: GS, version, number: '0000-008002', month: 10, method: 'Зарплата за месяц', lines: [{ name: 'Иванов Иван', amount: '47850.00', idFot: 1 }] });

    // dry-run показывает снятие, но ничего не меняет.
    expect((await post(xml(premium(1)), true))[0].warnings).toEqual([expect.stringContaining('снята строка Иванов Иван 144880.00 за 2026-10')]);
    expect(await toPayLines()).toHaveLength(2);
    // Пришла только премия — строка Иванова снята целиком; Петров на месте; повтор ничего не меняет.
    await post(xml(premium(1)));
    expect(await toPayLines()).toEqual([{ employee_id: 2, amount: '100.00' }]);
    expect((await post(xml(premium(1))))[0].action).toBe('unchanged');
    expect((await sql('SELECT count(*)::int AS n FROM payroll_1c_payout_to_pay_superseded'))[0].n).toBe(1);
    // Пришла и зарплата; отмена премии — зарплата ещё есть, строка не возвращается; отмена зарплаты — возвращается.
    await post(xml(salary(1)));
    expect((await cancel([{ guid: GP, version: 2 }]))[0].warnings).toEqual([]);
    expect(await toPayLines()).toEqual([{ employee_id: 2, amount: '100.00' }]);
    expect((await cancel([{ guid: GS, version: 2 }]))[0].warnings).toEqual([expect.stringContaining('возвращена строка Иванов Иван 144880.00')]);
    expect(await toPayLines()).toEqual([{ employee_id: 1, amount: '144880.00' }, { employee_id: 2, amount: '100.00' }]);
    expect((await cancel([{ guid: GS, version: 2 }]))[0].action).toBe('unchanged');
    expect(await toPayLines()).toHaveLength(2);
    // Премия снова (версия 3) — снята; откат этой выгрузки — строка возвращается.
    await post(xml(premium(3)));
    expect(await toPayLines()).toEqual([{ employee_id: 2, amount: '100.00' }]);
    const [batch] = await sql(`SELECT batch_id::text AS id FROM payroll_1c_payout_api_batches ORDER BY received_at DESC, batch_id LIMIT 1`);
    const rolled = await rollbackPayoutApiBatch({ batchId: batch.id, by: 'Тест', apply: true });
    expect(rolled.toPay).toEqual([expect.objectContaining({ action: 'restore', employeeId: 1 })]);
    expect(await toPayLines()).toEqual([{ employee_id: 1, amount: '144880.00' }, { employee_id: 2, amount: '100.00' }]);
    expect((await sql(`SELECT action FROM payroll_1c_payout_imports WHERE document_id = $1 ORDER BY id`, [toPay.id])).map(row => row.action))
      .toEqual(['supersede', 'restore', 'supersede', 'restore']);
  });

  it('правка в «Ведомостях 1С»: та же версия и то же содержимое из 1С — правка остаётся; новая — данные 1С, месяц и сумма той же строки из ФОТ', async () => {
    const GE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
    const docE = (version: number, ivanov = '1000.00', comment = 'Аванс') => xmlDoc({ guid: GE, version, number: '0000-006001', comment, lines: [
      { name: 'Иванов Иван', amount: ivanov, idFot: 1, basis: 'аванс' }, { name: 'Пётр Неизвестный', amount: '500.00' },
    ] });
    await post(xml(docE(1)));
    const [{ id }] = await sql('SELECT id::int AS id FROM payroll_1c_payout_documents WHERE doc_guid = $1::uuid', [GE]);
    const docE1 = async () => (await sql(
      'SELECT revision, comment, total_amount::text AS total FROM payroll_1c_payout_documents WHERE id = $1', [id]))[0];
    const linesE = async () => sql(
      `SELECT full_name_1c, amount::text AS amount, employee_id, resolution, period_month::text AS period_month
         FROM payroll_1c_payout_lines WHERE document_id = $1 ORDER BY line_no`, [id]);

    // В обход правки и API ведомость из API по-прежнему не меняется.
    await expect(sql('UPDATE payroll_1c_payout_lines SET amount = 1 WHERE document_id = $1', [id])).rejects.toThrow('пришла из 1С по API');

    // Строка без сотрудника: сумма 500 → 600 и месяц — октябрь; шапка — комментарий.
    const line2 = { full_name_1c: 'Пётр Неизвестный', employee_id: null, month: '2026-10', amount: '600.00', basis: null };
    expect(await editPayoutLine({ documentId: id, lineNo: 2, expectedRevision: 1, fields: line2, userId: null }))
      .toMatchObject({ action: 'edited', revision: 2 });
    const header = { doc_date: '2026-11-20', doc_number: '0000-006001', organization_inn: '7736255508', period_month: '2026-11',
      payment_method: 'Аванс', comment: 'Аванс (испр.)' };
    expect(await editPayoutHeader({ documentId: id, expectedRevision: 2, fields: header, userId: null }))
      .toMatchObject({ action: 'edited', revision: 3, changes: ['комментарий'] });
    const edited = [
      { full_name_1c: 'Иванов Иван', amount: '1000.00', employee_id: 1, resolution: 'auto_id_fot', period_month: null },
      { full_name_1c: 'Пётр Неизвестный', amount: '600.00', employee_id: null, resolution: 'unmatched', period_month: '2026-10-01' },
    ];
    expect(await linesE()).toEqual(edited);
    expect(await docE1()).toEqual({ revision: 3, comment: 'Аванс (испр.)', total: '1600.00' });

    // Та же версия и новая версия с тем же содержимым — ведомость не трогается.
    expect((await post(xml(docE(1))))[0].action).toBe('unchanged');
    expect((await post(xml(docE(2))))[0].action).toBe('unchanged');
    expect(await linesE()).toEqual(edited);
    expect(await docE1()).toEqual({ revision: 3, comment: 'Аванс (испр.)', total: '1600.00' });

    // Откат первой выгрузки после правки — отказ (ревизия изменилась).
    const [firstBatch] = await sql(`SELECT batch_id::text AS id FROM payroll_1c_payout_api_batches
                                     WHERE changes @> $1::jsonb ORDER BY received_at LIMIT 1`, [JSON.stringify([{ guid: GE, action: 'new' }])]);
    await expect(rollbackPayoutApiBatch({ batchId: firstBatch.id, by: 'Тест', apply: true })).rejects.toThrow('Откат невозможен');

    // Новая версия с другим содержимым: сумма Иванова и комментарий из 1С; у Петра строка в 1С та же (ФИО и 500) —
    // сумма 600 и месяц, исправленные в ФОТ, остаются (389); итог — Σ строк.
    const v3 = await post(xml(docE(3, '1100.00', 'Аванс v3')));
    expect(v3[0]).toMatchObject({ action: 'replace', warnings: [] });
    expect(await linesE()).toEqual([
      { full_name_1c: 'Иванов Иван', amount: '1100.00', employee_id: 1, resolution: 'auto_id_fot', period_month: null },
      { full_name_1c: 'Пётр Неизвестный', amount: '600.00', employee_id: null, resolution: 'unmatched', period_month: '2026-10-01' },
    ]);
    expect(await docE1()).toEqual({ revision: 4, comment: 'Аванс v3', total: '1700.00' });
    expect(await journal(GE)).toEqual(['new', 'edit', 'edit', 'replace']);
  });

  it('добавленный в ФОТ и исправленная сумма: новая версия из 1С — добавленный остаётся после строк 1С, сумма той же строки — из ФОТ, изменившейся — из 1С с предупреждением', async () => {
    const GA = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeea1';
    const docA = (version: number, comment: string, ivanov = '1000.00', extra: ILine[] = []) => xmlDoc({
      guid: GA, version, number: '0000-006010', comment, lines: [
        { name: 'Иванов Иван', amount: ivanov, idFot: 1 }, { name: 'Пётр Неизвестный', amount: '500.00' }, ...extra,
      ],
    });
    await post(xml(docA(1, 'v1')));
    const [{ id }] = await sql('SELECT id::int AS id FROM payroll_1c_payout_documents WHERE doc_guid = $1::uuid', [GA]);
    const rowsA = async () => sql(
      `SELECT line_no, full_name_1c, amount::text AS amount, employee_id, resolution FROM payroll_1c_payout_lines
        WHERE document_id = $1 ORDER BY line_no`, [id]);
    const totalA = async () => (await sql(
      `SELECT d.total_amount::text AS total, (SELECT sum(amount)::text FROM payroll_1c_payout_lines WHERE document_id = d.id) AS lines
         FROM payroll_1c_payout_documents d WHERE d.id = $1`, [id]))[0];
    const line = (name: string, employeeId: number | null, amount: string) => ({ full_name_1c: name, employee_id: employeeId, month: '2026-11', amount, basis: null });

    // «Добавить» 2 → +300 ему, −300 у Иванова: итог прежний.
    expect(await addPayoutLine({ documentId: id, expectedRevision: 1, employeeId: 2, userId: null })).toMatchObject({ line_no: 3 });
    await editPayoutLine({ documentId: id, lineNo: 3, expectedRevision: 2, fields: line('', 2, '300.00'), userId: null });
    await editPayoutLine({ documentId: id, lineNo: 1, expectedRevision: 3, fields: line('Иванов Иван', 1, '700.00'), userId: null });
    expect(await totalA()).toEqual({ total: '1500.00', lines: '1500.00' });

    // Новая версия, строки 1С те же: сумма ФОТ Иванова и добавленный остаются; ложных предупреждений нет.
    const v2 = await post(xml(docA(2, 'v2')));
    expect(v2[0]).toMatchObject({ action: 'replace', warnings: [] });
    expect(await rowsA()).toEqual([
      { line_no: 1, full_name_1c: 'Иванов Иван', amount: '700.00', employee_id: 1, resolution: 'auto_id_fot' },
      { line_no: 2, full_name_1c: 'Пётр Неизвестный', amount: '500.00', employee_id: null, resolution: 'unmatched' },
      { line_no: 3, full_name_1c: 'Сотрудник 2', amount: '300.00', employee_id: 2, resolution: 'added' },
    ]);
    expect(await totalA()).toEqual({ total: '1500.00', lines: '1500.00' });
    expect((await listEmployeePayouts1c(2, '2026-11', '2026-11')).find(row => row.document_id === id)).toMatchObject({ amount: '300.00' });

    // В 1С строк стало больше: добавленный — после строк 1С, номера не сталкиваются.
    expect((await post(xml(docA(3, 'v3', '1000.00', [{ name: 'Новый Человек', amount: '250.00' }]))))[0]).toMatchObject({ action: 'replace', warnings: [] });
    expect((await rowsA()).map(row => [row.line_no, row.amount, row.resolution])).toEqual([
      [1, '700.00', 'auto_id_fot'], [2, '500.00', 'unmatched'], [3, '250.00', 'unmatched'], [4, '300.00', 'added'],
    ]);
    expect(await totalA()).toEqual({ total: '1750.00', lines: '1750.00' });

    // Строка Иванова в 1С изменилась — сумма из 1С и предупреждение (ответ, журнал, окно ведомости); добавленный остаётся.
    const v4 = await post(xml(docA(4, 'v4', '1200.00', [{ name: 'Новый Человек', amount: '250.00' }])));
    expect(v4[0].warnings).toEqual(['Иванов Иван: сумма 700.00, исправленная в ФОТ, заменена суммой из 1С — строка в 1С изменилась, проверьте итог']);
    expect((await rowsA()).map(row => [row.line_no, row.amount, row.resolution])).toEqual([
      [1, '1200.00', 'auto_id_fot'], [2, '500.00', 'unmatched'], [3, '250.00', 'unmatched'], [4, '300.00', 'added'],
    ]);
    expect(await totalA()).toEqual({ total: '2250.00', lines: '2250.00' });
    expect((await getPayoutJournalDoc(id))?.document.warnings).toEqual(v4[0].warnings);

    // У добавленного в новой версии своя строка 1С — предупреждение о двойном учёте.
    const v5 = await post(xml(docA(5, 'v5', '1200.00', [{ name: 'Сидоров Сидор', amount: '80.00', idFot: 2 }])));
    expect(v5[0].warnings).toEqual(['Сотрудник 2: добавлен в ФОТ, а в новой версии из 1С у него есть своя строка — проверьте, не учтена ли сумма дважды']);
    // В окне — предупреждения всех версий после последней правки; правка ведомости их убирает.
    expect((await getPayoutJournalDoc(id))?.document.warnings).toEqual([...v4[0].warnings, ...v5[0].warnings]);
    const [{ revision }] = await sql('SELECT revision FROM payroll_1c_payout_documents WHERE id = $1', [id]);
    expect(revision).toBe(8);
    await editPayoutLine({ documentId: id, lineNo: 4, expectedRevision: 8, fields: line('', 2, '0'), userId: null });
    expect((await getPayoutJournalDoc(id))?.document.warnings).toEqual([]);
    expect(await totalA()).toEqual({ total: '1780.00', lines: '1780.00' });

    // Отмена и повторное проведение — добавленный возвращается из снимка отмены.
    await cancel([{ guid: GA, version: 6 }]);
    expect(await rowsA()).toEqual([]);
    expect((await post(xml(docA(7, 'v7', '1200.00', [{ name: 'Сидоров Сидор', amount: '80.00', idFot: 2 }]))))[0].action).toBe('restore');
    expect((await rowsA()).map(row => [row.line_no, row.amount, row.resolution])).toEqual([
      [1, '1200.00', 'auto_id_fot'], [2, '500.00', 'unmatched'], [3, '80.00', 'auto_id_fot'], [4, '0.00', 'added'],
    ]);
    expect(await totalA()).toEqual({ total: '1780.00', lines: '1780.00' });

    // Правка после выгрузки — откат этой выгрузки отказывает (ревизия изменилась), добавленный остаётся.
    const [last] = await sql(`SELECT batch_id::text AS id FROM payroll_1c_payout_api_batches
                               WHERE changes @> $1::jsonb ORDER BY received_at DESC LIMIT 1`, [JSON.stringify([{ guid: GA }])]);
    const [{ revision: current }] = await sql('SELECT revision FROM payroll_1c_payout_documents WHERE id = $1', [id]);
    await editPayoutLine({ documentId: id, lineNo: 4, expectedRevision: Number(current), fields: line('', 2, '10.00'), userId: null });
    await expect(rollbackPayoutApiBatch({ batchId: last.id, by: 'Тест', apply: true })).rejects.toThrow('Откат невозможен');
    expect((await rowsA()).at(-1)).toMatchObject({ line_no: 4, amount: '10.00', resolution: 'added' });
  });

  it('правка вида ведомости API снимает и возвращает строку «ЗП к выплате» (сверка по состоянию)', async () => {
    const [toPay] = await sql(`SELECT id::int AS id FROM payroll_1c_payout_documents WHERE origin = 'to_pay'`);
    const toPayLines = async () => (await sql('SELECT employee_id FROM payroll_1c_payout_lines WHERE document_id = $1 ORDER BY line_no', [toPay.id]))
      .map(row => row.employee_id);
    expect(await toPayLines()).toEqual([1, 2]);
    const GT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
    await post(xml(xmlDoc({ guid: GT, version: 1, number: '0000-006002', month: 10, method: 'Аванс', lines: [{ name: 'Иванов Иван', amount: '10.00', idFot: 1 }] })));
    const [{ id }] = await sql('SELECT id::int AS id FROM payroll_1c_payout_documents WHERE doc_guid = $1::uuid', [GT]);
    const header = (method: string) => ({ doc_date: '2026-11-20', doc_number: '0000-006002', organization_inn: '7736255508',
      period_month: '2026-10', payment_method: method, comment: null });

    const premium = await editPayoutHeader({ documentId: id, expectedRevision: 1, fields: header('Премии'), userId: null });
    expect(premium.warnings).toEqual([expect.stringContaining('снята строка Иванов Иван 144880.00 за 2026-10')]);
    expect(await toPayLines()).toEqual([2]);
    const back = await editPayoutHeader({ documentId: id, expectedRevision: 2, fields: header('Аванс'), userId: null });
    expect(back.warnings).toEqual([expect.stringContaining('возвращена строка Иванов Иван 144880.00')]);
    expect(await toPayLines()).toEqual([1, 2]);
    expect((await sql(`SELECT action, source_format FROM payroll_1c_payout_imports WHERE document_id = $1 ORDER BY id DESC LIMIT 2`, [toPay.id])))
      .toEqual([{ action: 'restore', source_format: 'manual' }, { action: 'supersede', source_format: 'manual' }]);
  });

  it('добавленный в ведомость «Премии» не снимает свою «ЗП к выплате» (389)', async () => {
    const [toPay] = await sql(`SELECT id::int AS id FROM payroll_1c_payout_documents WHERE origin = 'to_pay'`);
    const toPayLines = async () => (await sql('SELECT employee_id FROM payroll_1c_payout_lines WHERE document_id = $1 ORDER BY line_no', [toPay.id]))
      .map(row => row.employee_id);
    expect(await toPayLines()).toEqual([1, 2]);
    const GP = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeea2';
    await post(xml(xmlDoc({ guid: GP, version: 1, number: '0000-006011', month: 10, method: 'Премии', lines: [{ name: 'Иванов Иван', amount: '10.00', idFot: 1 }] })));
    expect(await toPayLines()).toEqual([2]);
    const [{ id }] = await sql('SELECT id::int AS id FROM payroll_1c_payout_documents WHERE doc_guid = $1::uuid', [GP]);
    expect(await addPayoutLine({ documentId: id, expectedRevision: 1, employeeId: 2, userId: null })).toMatchObject({ warnings: [] });
    const edited = await editPayoutLine({ documentId: id, lineNo: 2, expectedRevision: 2, userId: null,
      fields: { full_name_1c: '', employee_id: 2, month: '2026-10', amount: '5.00', basis: null } });
    expect(edited.warnings).toEqual([]);
    expect(await toPayLines()).toEqual([2]);
    await cancel([{ guid: GP, version: 2 }]);
    expect(await toPayLines()).toEqual([1, 2]);
  });

  it('правка сотрудника строки — решение ФОТ: новая версия из 1С сохраняет выбранного и «без сотрудника» (ID_FOT главнее)', async () => {
    const GK = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3';
    const docK = (version: number, comment: string) => xmlDoc({ guid: GK, version, number: '0000-006003', comment, lines: [
      { name: 'Пётр Неизвестный', amount: '500.00' }, { name: 'Иванов Иван', amount: '700.00', idFot: 1 },
    ] });
    await post(xml(docK(1, 'v1')));
    const [{ id }] = await sql('SELECT id::int AS id FROM payroll_1c_payout_documents WHERE doc_guid = $1::uuid', [GK]);
    const linesK = async () => sql(
      'SELECT employee_id, resolution FROM payroll_1c_payout_lines WHERE document_id = $1 ORDER BY line_no', [id]);
    const line = (name: string, amount: string, employeeId: number | null) => ({ full_name_1c: name, employee_id: employeeId, month: '2026-11', amount, basis: null });
    await editPayoutLine({ documentId: id, lineNo: 1, expectedRevision: 1, fields: line('Пётр Неизвестный', '500.00', 2), userId: null });
    await editPayoutLine({ documentId: id, lineNo: 2, expectedRevision: 2, fields: line('Иванов Иван', '700.00', null), userId: null });
    expect(await linesK()).toEqual([{ employee_id: 2, resolution: 'confirmed' }, { employee_id: null, resolution: 'unmatched' }]);

    // Новая версия (другой комментарий — другое содержимое): выбранный в ФОТ остаётся; у второй 1С прислала ID_FOT — он главнее.
    expect((await post(xml(docK(2, 'v2'))))[0].action).toBe('replace');
    expect(await linesK()).toEqual([{ employee_id: 2, resolution: 'confirmed' }, { employee_id: 1, resolution: 'auto_id_fot' }]);
  });

  it('правка номера ведомости из файла (свой ГУИД): 1С находит её и по прежнему номеру, и по исправленному — без второй копии', async () => {
    const insertFile = async (guid: string, number: string) => {
      const [row] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                   organization_inn, total_amount, content_hash, revision, origin)
                 VALUES ($1::uuid, $2, '2026-11-20', '2026-11-01', 'Аванс', '7736255508', 40, $3, 1, 'file') RETURNING id`, [guid, number, HASH]);
      await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution)
                 VALUES ($1, 1, $2, 'Иванов Иван', 40, 1, 'auto_id_all')`, [row.id, `k-${number}`]);
      return Number(row.id);
    };
    const header = (number: string) => ({ doc_date: '2026-11-20', doc_number: number, organization_inn: '7736255508', period_month: '2026-11',
      payment_method: 'Аванс', comment: null });
    const apiDoc = (guid: string, number: string) => xmlDoc({ guid, version: 1, number, lines: [{ name: 'Иванов Иван', amount: '40.00', idFot: 1 }] });
    const count = async (numbers: string[]) => (await sql(
      'SELECT count(*)::int AS n FROM payroll_1c_payout_documents WHERE doc_number = ANY($1::text[])', [numbers]))[0].n;

    // Номер исправили на другой — 1С присылает прежний номер: та же ведомость переходит под API.
    const a = await insertFile('eeeeeeee-eeee-4eee-8eee-eeeeeeeee0a1', '0000-007101');
    await editPayoutHeader({ documentId: a, expectedRevision: 1, fields: header('0000-007199'), userId: null });
    expect((await sql('SELECT source_doc_number FROM payroll_1c_payout_documents WHERE id = $1', [a]))[0].source_doc_number).toBe('0000-007101');
    expect((await post(xml(apiDoc('eeeeeeee-eeee-4eee-8eee-eeeeeeeee0b1', '0000-007101'))))[0].action).toBe('adopted');
    expect(await count(['0000-007101', '0000-007199'])).toBe(1);

    // Опечатку в номере исправили на номер 1С — 1С присылает исправленный: тоже та же ведомость.
    const b = await insertFile('eeeeeeee-eeee-4eee-8eee-eeeeeeeee0a2', '0000-00711');
    await editPayoutHeader({ documentId: b, expectedRevision: 1, fields: header('0000-007111'), userId: null });
    expect((await post(xml(apiDoc('eeeeeeee-eeee-4eee-8eee-eeeeeeeee0b2', '0000-007111'))))[0].action).toBe('adopted');
    expect(await count(['0000-00711', '0000-007111'])).toBe(1);
  });

  it('пометка удаления / не проведена в XML: суммы снимаются, шапка в журнале; повтор, возврат, ведомость файла, надгробие, откат', async () => {
    const mark = (docXml: string, tags: string) => docXml.replace('</Док_Дата>', `</Док_Дата>${tags}`);
    const DELETED = '<Док_ПометкаУдаления>true</Док_ПометкаУдаления><Док_Проведен>false</Док_Проведен>';
    const UNPOSTED = '<Док_ПометкаУдаления>false</Док_ПометкаУдаления><Док_Проведен>false</Док_Проведен>';
    const POSTED = '<Док_ПометкаУдаления>false</Док_ПометкаУдаления><Док_Проведен>true</Док_Проведен>';
    // Сумма «Выплат на карту» сотрудника за сентябрь по ведомостям этого теста (0000-0100xx) — по строкам, как в «Расчётах».
    const paid = async (employeeId: number) => (await sql(
      `SELECT COALESCE(sum(l.amount), 0)::text AS total FROM payroll_1c_payout_lines l JOIN payroll_1c_payout_documents d ON d.id = l.document_id
        WHERE l.employee_id = $1 AND COALESCE(l.period_month, d.period_month) = '2026-09-01' AND d.doc_number LIKE '0000-0100%'`,
      [employeeId]))[0].total;
    const GM = 'abababab-abab-4bab-8bab-ababababab01';
    const docM = (version: number, tags = '') => mark(xmlDoc({ guid: GM, version, number: '0000-010001', month: 9, method: 'Аванс', lines: [
      { name: 'Иванов Иван', amount: '1000.00', idFot: 1 }, { name: 'Петров Пётр', amount: '300.00', idFot: 2 },
    ] }), tags);

    // Пришла действующей (как 30.11 — без признаков), затем та же версия с пометкой: снята, шапка и журнал на месте.
    expect((await post(xml(docM(1))))[0]).toMatchObject({ action: 'new', inactive_reason: null });
    expect(await paid(1)).toBe('1000.00');
    // dry_run ничего не меняет.
    expect((await post(xml(docM(1, DELETED)), true))[0]).toMatchObject({ action: 'cancelled', found: true });
    expect(await paid(1)).toBe('1000.00');
    const [cancelledM] = await post(xml(docM(1, DELETED)));
    expect(cancelledM).toMatchObject({ action: 'cancelled', inactive_reason: 'deletion_mark', found: true, total: '0.00', lines: 0, warnings: [] });
    expect(await paid(1)).toBe('0');
    expect(await paid(2)).toBe('0');
    expect(await lines(GM)).toEqual([]);
    expect(await state(GM)).toEqual({ version: 1, state: 'cancelled', has_doc: true });
    expect(await journal(GM)).toEqual(['new', 'cancel']);
    const [journalDoc] = (await listPayoutJournal(['2026-09'])).filter(doc => doc.doc_number === '0000-010001');
    expect(journalDoc).toMatchObject({ state: 'cancelled', lines: 0, total_amount: '1300.00', origin: 'api' });

    // Повтор той же версии без признака (старое сообщение очереди) — stale, не оживает; с пометкой — без изменений.
    expect((await post(xml(docM(1))))[0].action).toBe('stale');
    expect((await post(xml(docM(1, DELETED))))[0].action).toBe('unchanged');
    expect(await paid(1)).toBe('0');
    // Сняли пометку и провели (версия выше) — суммы вернулись; потом распровели — снова сняты.
    expect((await post(xml(docM(2, POSTED))))[0]).toMatchObject({ action: 'restore', inactive_reason: null });
    expect(await paid(1)).toBe('1000.00');
    expect((await post(xml(docM(3, UNPOSTED))))[0]).toMatchObject({ action: 'cancelled', inactive_reason: 'unposted' });
    expect(await paid(1)).toBe('0');
    expect(await journal(GM)).toEqual(['new', 'cancel', 'restore', 'cancel']);

    // Ведомость из файла (свой ГУИД) по номеру и дате: под API и снята; откат выгрузки — прежние ГУИД, origin и строки.
    const GFILE = 'abababab-abab-4bab-8bab-ababababab02';
    const GFROM1C = 'abababab-abab-4bab-8bab-ababababab03';
    const [file] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                 organization_inn, total_amount, content_hash, revision, origin)
               VALUES ($1::uuid, '0000-010002', '2026-11-20', '2026-09-01', 'Аванс', '7736255508', 250, $2, 1, 'file') RETURNING id`, [GFILE, HASH]);
    await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution)
               VALUES ($1, 1, 'k-file', 'Петров Пётр', 250, 2, 'auto_id_all')`, [file.id]);
    expect(await paid(2)).toBe('250.00');
    const fileDoc = mark(xmlDoc({ guid: GFROM1C, version: 4, number: '0000-010002', month: 9, lines: [{ name: 'Петров Пётр', amount: '250.00', idFot: 2 }] }), DELETED);
    expect((await post(xml(fileDoc)))[0]).toMatchObject({ action: 'cancelled', found: true });
    expect(await paid(2)).toBe('0');
    expect((await sql('SELECT doc_guid::text AS guid, origin, total_amount::text AS total FROM payroll_1c_payout_documents WHERE id = $1', [file.id]))[0])
      .toEqual({ guid: GFROM1C, origin: 'api', total: '250.00' });
    expect(await state(GFROM1C)).toEqual({ version: 4, state: 'cancelled', has_doc: true });
    const [cancelJournal] = await sql(`SELECT action, previous_header->>'origin' AS origin, jsonb_array_length(previous_lines) AS n
                                         FROM payroll_1c_payout_imports WHERE document_id = $1 ORDER BY id`, [file.id]);
    expect(cancelJournal).toEqual({ action: 'cancel', origin: 'file', n: 1 });
    const [batch] = await sql(`SELECT batch_id::text AS id FROM payroll_1c_payout_api_batches ORDER BY received_at DESC, batch_id LIMIT 1`);
    await rollbackPayoutApiBatch({ batchId: batch.id, by: 'Тест', apply: true });
    expect((await sql('SELECT doc_guid::text AS guid, origin FROM payroll_1c_payout_documents WHERE id = $1', [file.id]))[0])
      .toEqual({ guid: GFILE, origin: 'file' });
    expect(await paid(2)).toBe('250.00');
    expect(await state(GFROM1C)).toBeUndefined();

    // Ведомость из файла, перенесённая в ФОТ в август (в 1С — сентябрь): снята по пометке, потом проведена — строки
    // возвращаются в августе, как при обычном переходе под API (adopt).
    const GMOVED = 'abababab-abab-4bab-8bab-ababababab08';
    const GMOVED1C = 'abababab-abab-4bab-8bab-ababababab09';
    const [moved] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                 organization_inn, total_amount, content_hash, revision, origin)
               VALUES ($1::uuid, '0000-010005', '2026-11-20', '2026-08-01', 'Аванс', '7736255508', 90, $2, 1, 'file') RETURNING id`, [GMOVED, HASH]);
    await sql(`INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution)
               VALUES ($1, 1, 'k-moved', 'Иванов Иван', 90, 1, 'auto_id_all')`, [moved.id]);
    const movedDoc = (version: number, tags: string) => mark(xmlDoc({ guid: GMOVED1C, version, number: '0000-010005', month: 9,
      lines: [{ name: 'Иванов Иван', amount: '90.00', idFot: 1 }] }), tags);
    expect((await post(xml(movedDoc(1, UNPOSTED))))[0]).toMatchObject({ action: 'cancelled', found: true });
    expect(await lines(GMOVED1C)).toEqual([]);
    expect((await post(xml(movedDoc(2, POSTED))))[0].action).toBe('restore');
    expect((await sql(`SELECT d.period_month::text AS doc_period, l.period_month::text AS line_period, l.amount::text AS amount
                         FROM payroll_1c_payout_documents d JOIN payroll_1c_payout_lines l ON l.document_id = d.id WHERE d.id = $1`, [moved.id])))
      .toEqual([{ doc_period: '2026-09-01', line_period: '2026-08-01', amount: '90.00' }]);
    // Снова распровели и провели — август сохраняется (перенос — в снимке строк отмены).
    await post(xml(movedDoc(3, UNPOSTED)));
    await post(xml(movedDoc(4, POSTED)));
    expect((await sql('SELECT period_month::text AS line_period FROM payroll_1c_payout_lines WHERE document_id = $1', [moved.id])))
      .toEqual([{ line_period: '2026-08-01' }]);
    // Сняли пометку, но версию не подняли — ведомость остаётся снятой, в ответе предупреждение.
    await post(xml(movedDoc(5, DELETED)));
    const [sameVersion] = await post(xml(movedDoc(5, POSTED)));
    expect(sameVersion).toMatchObject({ action: 'stale', warnings: [expect.stringContaining('нужна «Док_Версия» больше 5')] });
    expect(await lines(GMOVED1C)).toEqual([]);

    // Нет в ФОТ — надгробие: та же версия потом не создаёт ведомость, новее — создаёт.
    const GNEW = 'abababab-abab-4bab-8bab-ababababab04';
    const docNew = (version: number, tags = '') => mark(xmlDoc({ guid: GNEW, version, number: '0000-010003', month: 9, lines: [{ name: 'Иванов Иван', amount: '70.00', idFot: 1 }] }), tags);
    const [tomb] = await post(xml(docNew(2, DELETED)));
    expect(tomb).toMatchObject({ action: 'cancelled', found: false, warnings: [expect.stringContaining('в ФОТ её нет')] });
    expect(await state(GNEW)).toEqual({ version: 2, state: 'cancelled', has_doc: false });
    expect((await post(xml(docNew(2))))[0].action).toBe('stale');
    expect(await paid(1)).toBe('0');

    // Ведомость бригады с тем же номером и датой — не трогается, запрос не отклоняется.
    const GBR = 'abababab-abab-4bab-8bab-ababababab05';
    await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                 organization_inn, total_amount, content_hash, revision, origin, source)
               VALUES ($1::uuid, '0000-010004', '2026-11-20', '2026-09-01', 'Премии', '7736255508', 0, $2, 1, 'brigade_sheet', 'brigade_sheet')`, [GBR, HASH]);
    const brigadeDoc = mark(xmlDoc({ guid: 'abababab-abab-4bab-8bab-ababababab06', version: 1, number: '0000-010004', month: 9, method: 'Премии',
      lines: [{ name: 'Иванов Иван', amount: '5.00', idFot: 1 }] }), DELETED);

    // Пакет вперемешку: действующая, бригада, снятая — ответ в порядке документов, всё в одной выгрузке.
    const docLive = xmlDoc({ guid: GNEW, version: 3, number: '0000-010003', month: 9, lines: [{ name: 'Иванов Иван', amount: '70.00', idFot: 1 }] });
    const mixed = await post(xml(docLive, brigadeDoc, docM(5, DELETED)));
    expect(mixed.map(result => [result.index, result.action, result.inactive_reason])).toEqual([
      [0, 'new', null], [1, 'already_loaded', 'deletion_mark'], [2, 'cancelled', 'deletion_mark'],
    ]);
    expect(mixed[1].warnings).toEqual([expect.stringContaining('ведомость бригады')]);
    expect(await state('abababab-abab-4bab-8bab-ababababab06')).toBeUndefined();
    expect(await paid(1)).toBe('70.00');
    expect(await state(GM)).toEqual({ version: 5, state: 'cancelled', has_doc: true });

    // Конфликт в любой ведомости пакета — ничего не записано, в том числе снятие.
    const GOTHER = 'abababab-abab-4bab-8bab-ababababab07';
    const clash = mark(xmlDoc({ guid: GOTHER, version: 1, number: '0000-010003', month: 9, lines: [{ name: 'Иванов Иван', amount: '70.00', idFot: 1 }] }), DELETED);
    expect(await codeOf(post(xml(docM(6, POSTED), clash)))).toBe('duplicate_conflict');
    expect(await state(GM)).toEqual({ version: 5, state: 'cancelled', has_doc: true });
    expect(await paid(1)).toBe('70.00');
  });

  it('журнал приёма и «Сверка с 1С»: успех, dry-run, 409, 400, та же версия с ID_FOT, «Снять — нет в 1С», возврат, отмена', async () => {
    const [RA, RB, RC, RD] = ['c0c0c0c0-0000-4000-8000-00000000000a', 'c0c0c0c0-0000-4000-8000-00000000000b',
      'c0c0c0c0-0000-4000-8000-00000000000c', 'c0c0c0c0-0000-4000-8000-00000000000d'];
    const dec = (guid: string, number: string, amount: string, over: { version?: number; idFot?: number; basis?: string } = {}) => xmlDoc({
      guid, version: over.version ?? 1, number, month: 8, method: 'Зарплата за месяц',
      lines: [{ name: 'Иванов Иван', amount, idFot: over.idFot, basis: over.basis }, { name: 'Пётр Неизвестный', amount: '1.00' }],
    });
    const receipts = async (guid: string | null) => sql(
      `SELECT kind, dry_run, http_status, error_code, result, message, version::int AS version, total_1c::text AS total,
              lines_1c, lines_sum_1c::text AS lines_sum, to_char(period_month, 'YYYY-MM') AS month, organization_inn
         FROM payroll_1c_payout_api_receipts WHERE doc_guid IS NOT DISTINCT FROM $1::uuid ORDER BY id`, [guid]);
    const docId = async (guid: string) => (await sql(
      'SELECT id::int AS id, revision FROM payroll_1c_payout_documents WHERE doc_guid = $1::uuid', [guid]))[0] as { id: number; revision: number };
    const byGuid = (rows: Array<{ guid: string | null }>, guid: string) => rows.find(row => row.guid === guid);

    // Успех: по строке на ведомость — реквизиты, итог, строки и ответ ФОТ.
    await post(xml(dec(RA, '0000-012001', '100.00'), dec(RB, '0000-012002', '200.00'), dec(RD, '0000-012004', '400.00')));
    expect(await receipts(RA)).toEqual([{ kind: 'payouts', dry_run: false, http_status: 200, error_code: null, result: 'new', message: null,
      version: 1, total: '101.00', lines_1c: 2, lines_sum: '101.00', month: '2026-08', organization_inn: '7736255508' }]);

    // dry-run — тоже в журнале, с отметкой.
    await post(xml(dec(RA, '0000-012001', '100.00')), true);
    expect((await receipts(RA)).map(row => [row.dry_run, row.result])).toEqual([[false, 'new'], [true, 'unchanged']]);

    // 409: у причины — её код, у остальных ведомостей пакета — «пакет не принят».
    expect(await codeOf(post(xml(dec(RA, '0000-012001', '150.00'), dec(RC, '0000-012003', '300.00'))))).toBe('revision_conflict');
    expect((await receipts(RA)).at(-1)).toMatchObject({ http_status: 409, error_code: 'revision_conflict', result: 'revision_conflict' });
    expect((await receipts(RC)).at(-1)).toMatchObject({ http_status: 409, result: 'rejected', message: expect.stringContaining('пакет не принят') });

    // 400: XML не разобран — одна строка без ведомости.
    const invalidBefore = (await receipts(null)).length;
    expect(await codeOf(post('<не xml'))).toMatch(/^other: /);
    expect((await receipts(null)).slice(invalidBefore)).toMatchObject([{ http_status: 400, error_code: 'invalid_xml', result: 'invalid' }]);

    // Та же версия, те же деньги, но с ID_FOT и основанием — замена, а не 409.
    const [same] = await post(xml(dec(RA, '0000-012001', '100.00', { idFot: 1, basis: 'зарплата' })));
    expect(same.action).toBe('replace');
    expect((await lines(RA))[0]).toMatchObject({ employee_id: 1, basis: 'зарплата', amount: '100.00' });

    // Сверка: A и B совпадают и с журналом, C не принята (в ФОТ её нет), D — тоже совпадает.
    let rec = await reconcilePayoutMonth({ month: '2026-08', since: null });
    expect(byGuid(rec.rows, RA)).toMatchObject({ status: 'ok', result: 'replace', version_1c: '1', version_fot: '1' });
    expect(byGuid(rec.rows, RB)).toMatchObject({ status: 'ok', total_1c: '201.00', total_fot: '201.00', lines_1c: 2, lines_fot: 2 });
    expect(byGuid(rec.rows, RC)).toMatchObject({ status: 'not_accepted', document_id: null });
    expect(rec.summary).toMatchObject({ sent: 4, sent_amount: '1004.00', fot: 3, fot_amount: '703.00' });

    // Правка суммы в «Ведомостях 1С» — расходится с 1С.
    const b = await docId(RB);
    await editPayoutLine({ documentId: b.id, lineNo: 2, expectedRevision: b.revision,
      fields: { full_name_1c: 'Пётр Неизвестный', employee_id: null, month: '2026-08', amount: '2.00', basis: null }, userId: null });
    rec = await reconcilePayoutMonth({ month: '2026-08', since: null });
    expect(byGuid(rec.rows, RB)).toMatchObject({ status: 'differs', note: expect.stringContaining('исправлена в «Ведомостях 1С»') });

    // D 1С присылала только «позавчера»; с сегодняшнего дня (МСК) прислала A, B — D «1С не прислала», снять можно.
    await sql(`UPDATE payroll_1c_payout_api_receipts SET received_at = received_at - interval '2 days' WHERE doc_guid = $1::uuid`, [RD]);
    const [{ today }] = await sql(`SELECT (now() AT TIME ZONE 'Europe/Moscow')::date::text AS today`);
    rec = await reconcilePayoutMonth({ month: '2026-08', since: today });
    expect(byGuid(rec.rows, RD)).toMatchObject({ status: 'missing_in_1c', removable: true });
    const d = await docId(RD);
    // A 1С присылала с этой даты — не снимается; ревизия не та — 409.
    const a = await docId(RA);
    await expect(removePayoutMissingIn1c({ documentId: a.id, expectedRevision: a.revision, month: '2026-08', since: today, userId: null }))
      .rejects.toThrow('1С присылала эту ведомость');
    await expect(removePayoutMissingIn1c({ documentId: d.id, expectedRevision: d.revision + 5, month: '2026-08', since: today, userId: null }))
      .rejects.toThrow('Ведомость изменилась');
    // Без даты полной отправки месяца — нельзя.
    await expect(removePayoutMissingIn1c({ documentId: d.id, expectedRevision: d.revision, month: '2026-08', since: null, userId: null }))
      .rejects.toThrow('Укажите «Присланы с»');
    expect(await removePayoutMissingIn1c({ documentId: d.id, expectedRevision: d.revision, month: '2026-08', since: today, userId: null }))
      .toMatchObject({ action: 'removed', revision: d.revision + 1 });
    expect(await removePayoutMissingIn1c({ documentId: d.id, expectedRevision: d.revision, month: '2026-08', since: today, userId: null }))
      .toMatchObject({ action: 'unchanged' });
    expect(await lines(RD)).toEqual([]);
    expect((await sql('SELECT state, cancel_source FROM payroll_1c_payout_api_states WHERE doc_guid = $1::uuid', [RD]))[0])
      .toEqual({ state: 'cancelled', cancel_source: 'fot' });
    rec = await reconcilePayoutMonth({ month: '2026-08', since: today });
    expect(byGuid(rec.rows, RD)).toMatchObject({ status: 'removed', note: expect.stringContaining('снята в ФОТ') });
    expect((await sql(`SELECT action, source_format FROM payroll_1c_payout_imports WHERE document_id = $1 ORDER BY id DESC LIMIT 1`, [d.id]))[0]).toEqual({ action: 'cancel', source_format: 'manual' });

    // 1С прислала D той же версией — она в 1С есть: возврат, состояние действует, сверка — совпадает.
    expect((await post(xml(dec(RD, '0000-012004', '400.00'))))[0].action).toBe('restore');
    expect((await lines(RD)).map(line => line.amount)).toEqual(['400.00', '1.00']);
    expect((await sql('SELECT state, cancel_source FROM payroll_1c_payout_api_states WHERE doc_guid = $1::uuid', [RD]))[0])
      .toEqual({ state: 'active', cancel_source: null });
    rec = await reconcilePayoutMonth({ month: '2026-08', since: today });
    expect(byGuid(rec.rows, RD)).toMatchObject({ status: 'ok' });

    // Отмена из 1С — в журнале kind cancel; сверка: отменена в 1С и снята в ФОТ — совпадает.
    await cancel([{ guid: RA, version: 2 }]);
    expect((await receipts(RA)).at(-1)).toMatchObject({ kind: 'cancel', result: 'cancelled', version: 2, total: null });
    rec = await reconcilePayoutMonth({ month: '2026-08', since: today });
    expect(byGuid(rec.rows, RA)).toMatchObject({ status: 'ok', state_1c: 'cancel', state_fot: 'cancelled' });

    // Ведомость бригады, которую 1С прислала под своим ГУИДом, — «уже загружена»: пара по номеру и дате, совпадает.
    const RBR = 'c0c0c0c0-0000-4000-8000-0000000000b1';
    const [brigade] = await sql(`INSERT INTO payroll_1c_payout_documents (doc_guid, doc_number, doc_date, period_month, payment_method,
                 organization_inn, total_amount, content_hash, revision, origin, source)
               VALUES ($1::uuid, '0000-012009', '2026-11-20', '2026-08-01', 'Премии', '7736255508', 50, $2, 1, 'brigade_sheet', 'brigade_sheet')
               RETURNING id::int AS id`, ['c0c0c0c0-0000-4000-8000-0000000000b0', HASH]);
    const [loaded] = await post(xml(xmlDoc({ guid: RBR, version: 1, number: '0000-012009', month: 8, method: 'Премии',
      lines: [{ name: 'Иванов Иван', amount: '50.00', idFot: 1 }] })));
    expect(loaded.action).toBe('already_loaded');
    rec = await reconcilePayoutMonth({ month: '2026-08', since: today });
    expect(byGuid(rec.rows, RBR)).toMatchObject({ status: 'ok', document_id: brigade.id, total_1c: '50.00', total_fot: '50.00' });
    expect(rec.rows.filter(item => item.document_id === brigade.id)).toHaveLength(1);

    // Прежний бэкенд после миграции 395 возвращает снятую, не трогая cancel_source, — CHECK его не роняет.
    await sql(`UPDATE payroll_1c_payout_api_states SET state = 'active', api_hash = $2 WHERE doc_guid = $1::uuid`, [RA, HASH]);
    expect((await sql('SELECT state, cancel_source FROM payroll_1c_payout_api_states WHERE doc_guid = $1::uuid', [RA]))[0])
      .toEqual({ state: 'active', cancel_source: '1c' });
  });
});
