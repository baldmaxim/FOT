import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

// Реестры ФСС (миграция 411) на настоящем PostgreSQL: перенос строк 356 (сентябрь, реестр из файла) — повторный запуск
// 411 ничего не меняет, галочек нет; приём того же реестра из 1С (adopt); другой ГУИД с тем же номером — 409; снятый
// неизвестный реестр — надгробие, опоздавшая старая версия — stale, новая — restore; две одновременные копии сверх
// лимита — проходит одна; строка 1С исчезла — копия осиротела, без галочки, возвращённая строка её не оживляет;
// удалённая карточка сотрудника — вычета нет; повтор копии по operation_id — та же копия; тот же больничный во втором
// реестре отметить нельзя; «Месяц для отражения» переносит вычет. Сопоставление строк с сотрудниками замокано (по
// ID_FOT). Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД.

const PG_URL = process.env.FOT_TEST_PG_URL;
vi.hoisted(() => {
  if (process.env.FOT_TEST_PG_URL) process.env.DATABASE_URL = process.env.FOT_TEST_PG_URL;
});

vi.mock('./payroll-1c-payouts.api-lines.js', () => ({
  resolvePayoutApiLines: vi.fn(async (doc: { lines: Array<{ lineKey: string; idFot: number | null }> }) => doc.lines.map(line => (
    line.idFot !== null
      ? { lineKey: line.lineKey, employeeId: line.idFot, resolution: 'auto_id_fot', reason: 'API 1С: по ID_FOT', warning: null }
      : { lineKey: line.lineKey, employeeId: null, resolution: 'unmatched', reason: 'API 1С: нет в ФОТ — без сотрудника', warning: null }
  ))),
}));

import { closeDb } from '../../config/postgres.js';
import { applyFssApi } from './payroll-fss.api.service.js';
import { copyFssLine, editFssLine } from './payroll-fss.edit.js';
import type { IFssLineFields } from './payroll-fss.edit.rules.js';
import { getFssRegistry, listEmployeeFssSalary, listFssRegistries } from './payroll-fss.journal.js';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../../docs/migrations/${name}`, import.meta.url)), 'utf8');
let raw: Pool | null = null;
const sql = async (text: string, params: unknown[] = []) => (await raw!.query(text, params)).rows;

const INN_SU10 = '7736255508';
const G70 = '70000000-0000-4000-8000-000000000000';
const G_DUP = '71000000-0000-4000-8000-000000000000';
const G_T = '72000000-0000-4000-8000-000000000000';
const USER = 'b0000000-0000-4000-8000-000000000000';

interface IXmlLine { name: string; idFot?: number; eln: string; net: string; gross: string; ndfl: string; from: number; to: number; days: number }
const AGARKOV: IXmlLine = { name: 'Агарков Алексей Эдуардович', idFot: 1, eln: '910000000001', net: '7752,6', gross: '8910,6', ndfl: '1158', from: 1, to: 6, days: 6 };
const AZIMOV: IXmlLine = { name: 'Азимов Азим', idFot: 2, eln: '910000000002', net: '7190,2', gross: '8264,2', ndfl: '1074', from: 8, to: 12, days: 5 };
const NOBODY: IXmlLine = { name: 'Неизвестный Никто', eln: '910000000003', net: '870', gross: '1000', ndfl: '130', from: 14, to: 16, days: 3 };

const day = (tag: string, d: number) => `<${tag}><Год>2026</Год><Мес>9</Мес><День>${d}</День></${tag}>`;
const fssXml = (input: { guid: string; number?: string; version: number; lines: IXmlLine[]; extraRoot?: string }) => `<?xml version="1.0" encoding="UTF-8"?>
<зп_документы_31><имя>РеестрПрямыхВыплатФСС_из_ЗУП_Предст_31_В_ЗУП_УПР</имя><версия>1.0</версия>
<имя_док>Выгрузить_в_уб_ПрямыхВыплатФСС</имя_док><организация_инн>${INN_SU10}</организация_инн><организация_имя>ООО "СУ-10"</организация_имя>
<Док_Гуид>${input.guid}</Док_Гуид><Док_Номер>${input.number ?? '000000070'}</Док_Номер><Док_Версия>${input.version}</Док_Версия>
${day('Док_Дата', 30)}${day('ПериодРегистрации', 1)}${input.extraRoot ?? ''}<РеестрыФСС>
${input.lines.map(line => `<РеестрФСС><ФизЛицо><наименование>${line.name}</наименование>${line.idFot ? `<ID_FOT>${line.idFot}</ID_FOT>` : ''}</ФизЛицо>
<НомерЛисткаНетрудоспособности>${line.eln}</НомерЛисткаНетрудоспособности><Дней_ФСС>${line.days}</Дней_ФСС>
<Сумма_Всего_ФСС>${line.gross}</Сумма_Всего_ФСС><Сумма_НДФЛ_ФСС>${line.ndfl}</Сумма_НДФЛ_ФСС>
<Сумма_Всего_БезНДФЛ_ФСС>${line.net}</Сумма_Всего_БезНДФЛ_ФСС>${day('ДатаНачалаОплаты', line.from)}${day('ДатаОкончанияОплаты', line.to)}</РеестрФСС>`).join('')}
</РеестрыФСС></зп_документы_31>`;
const post = (body: string) => applyFssApi({ xml: body, keyId: null, dryRun: false });

const fields = (amount: string, reflect: boolean, over: Partial<IFssLineFields['values']> = {}): IFssLineFields => ({
  values: {
    dateFrom: '2026-09-01', dateTo: '2026-09-02', days: 2, grossCents: Math.round(Number(amount) * 115), ndflCents: 0,
    amountCents: Math.round(Number(amount) * 100), ...over,
  },
  reflect,
  reflectMonth: '2026-09-01',
});

const registry70 = async () => {
  const [item] = (await listFssRegistries(['2026-09'])).filter(registry => registry.guid === G70);
  return (await getFssRegistry(item.id))!;
};

describe.skipIf(!PG_URL)('реестры ФСС — PostgreSQL', () => {
  beforeAll(async () => {
    const { Pool: PgPool } = await import('pg');
    raw = new PgPool({ connectionString: PG_URL, max: 3 });
    await sql(`DROP TABLE IF EXISTS payroll_fss_journal, payroll_fss_payments, payroll_fss_registries, payroll_remainder_exports,
                 payroll_remainder_approvals, employees, user_profiles, data_api_keys CASCADE`);
    await sql('CREATE TABLE employees (id int PRIMARY KEY, full_name text)');
    await sql('CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text)');
    await sql('CREATE TABLE data_api_keys (id uuid PRIMARY KEY)');
    // Отметки «К выплате» (391) и подтверждения 1С (394) — только столбцы, которые трогает 411, и прежние CHECK.
    await sql(`CREATE TABLE payroll_remainder_approvals (employee_id int, net numeric(12,2), paid numeric(12,2), amount numeric(12,2),
                 CHECK (amount = net - paid))`);
    await sql(`CREATE TABLE payroll_remainder_exports (employee_id int, net numeric(12,2), paid numeric(12,2), remainder numeric(12,2),
                 CHECK (remainder = net - paid))`);
    await sql(`INSERT INTO employees VALUES (1, 'Агарков Алексей Эдуардович'), (2, 'Азимов Азим')`);
    await sql(`INSERT INTO user_profiles VALUES ($1, 'Бухгалтер')`, [USER]);
    await sql(`INSERT INTO payroll_remainder_approvals VALUES (1, 100, 40, 60)`);
    await sql(read('356_payroll_fss_payments.sql'));
    // Сентябрь до 411 — как на проде: реестр 000000070 разовым SQL из файла, без «Больничного листа».
    await sql(`INSERT INTO payroll_fss_payments (registry_guid, registry_number, registry_date, period_month, registry_hash, line_no,
                 full_name_1c, sick_leave_number, date_from, date_to, days, amount_gross, ndfl, amount, employee_id, resolution_reason)
               VALUES
                 ($1, '000000070', '2026-09-30', '2026-09-01', $2, 1, 'Агарков Алексей Эдуардович', '910000000001',
                  '2026-09-01', '2026-09-06', 6, 8910.60, 1158.00, 7752.60, 1, 'файл: по ФИО'),
                 ($1, '000000070', '2026-09-30', '2026-09-01', $2, 2, 'Азимов Азим', '910000000002',
                  '2026-09-08', '2026-09-12', 5, 8264.20, 1074.00, 7190.20, 2, 'файл: по ФИО'),
                 ($1, '000000070', '2026-09-30', '2026-09-01', $2, 3, 'Неизвестный Никто', '910000000003',
                  '2026-09-14', '2026-09-16', 3, 1000.00, 130.00, 870.00, NULL, 'файл: без сотрудника')`, [G70, 'a'.repeat(64)]);
    // 411 дважды: повторный запуск безопасен.
    await sql(read('411_payroll_fss_registries.sql'));
    await sql(read('411_payroll_fss_registries.sql'));
  });

  afterAll(async () => {
    await closeDb();
    await raw?.end();
  });

  it('411 по строкам 356: реестр из файла, значения 1С, без галочек; повторный запуск ничего не меняет', async () => {
    expect(await sql(`SELECT registry_number, to_char(registry_date, 'YYYY-MM-DD') AS registry_date, organization_inn, origin, state,
                        version, revision FROM payroll_fss_registries`)).toEqual([{
      registry_number: '000000070', registry_date: '2026-09-30', organization_inn: INN_SU10, origin: 'file', state: 'active',
      version: null, revision: 1,
    }]);
    expect(await sql(`SELECT line_no, line_kind, source_amount::text AS source_amount, amount::text AS amount, source_days,
                        reflect_in_salary, to_char(reflect_month, 'YYYY-MM-DD') AS reflect_month, registry_id IS NOT NULL AS linked
                        FROM payroll_fss_payments ORDER BY line_no`)).toEqual([
      { line_no: 1, line_kind: '1c', source_amount: '7752.60', amount: '7752.60', source_days: 6, reflect_in_salary: false, reflect_month: '2026-09-01', linked: true },
      { line_no: 2, line_kind: '1c', source_amount: '7190.20', amount: '7190.20', source_days: 5, reflect_in_salary: false, reflect_month: '2026-09-01', linked: true },
      { line_no: 3, line_kind: '1c', source_amount: '870.00', amount: '870.00', source_days: 3, reflect_in_salary: false, reflect_month: '2026-09-01', linked: true },
    ]);
    // Прежние отметки «К выплате» (ФСС 0) проходят новый CHECK.
    expect(await sql('SELECT fss::text AS fss, amount::text AS amount FROM payroll_remainder_approvals')).toEqual([{ fss: '0.00', amount: '60.00' }]);
    await expect(sql('INSERT INTO payroll_remainder_approvals (employee_id, net, paid, amount, fss) VALUES (2, 100, 40, 60, 10)'))
      .rejects.toThrow(/payroll_remainder_approvals_amount_fss/);
    const registry = await registry70();
    expect(registry).toMatchObject({ lines: 3, unmatched_lines: 1, amount: '15812.80', reflected_amount: '0.00', warnings: [] });
    expect(await listEmployeeFssSalary(1, '2026-09')).toEqual([]);
  });

  it('тот же реестр из 1С — под API (adopt) без галочек; другой ГУИД с тем же номером и датой — 409', async () => {
    const adopted = await post(fssXml({ guid: G70, version: 1, lines: [AGARKOV, AZIMOV, NOBODY] }));
    expect(adopted).toMatchObject({ action: 'adopted', lines: 3, lines_matched: 2, total: '15812.80', warnings: [] });
    expect(await sql('SELECT origin, version::text AS version FROM payroll_fss_registries')).toEqual([{ origin: 'api', version: '1' }]);
    const registry = await registry70();
    expect(registry.lines_list.map(line => [line.line_no, line.line_kind, line.amount, line.reflect_in_salary])).toEqual([
      [1, '1c', '7752.60', false], [2, '1c', '7190.20', false], [3, '1c', '870.00', false],
    ]);
    // Повтор той же версии — unchanged.
    expect((await post(fssXml({ guid: G70, version: 1, lines: [AGARKOV, AZIMOV, NOBODY] }))).action).toBe('unchanged');
    await expect(post(fssXml({ guid: G_DUP, version: 1, lines: [AGARKOV] })))
      .rejects.toMatchObject({ status: 409, code: 'duplicate_conflict' });
  });

  it('снятый неизвестный реестр — надгробие: старая версия — stale, новая — restore', async () => {
    const cancelled = await post(fssXml({
      guid: G_T, number: '000000080', version: 5, lines: [AZIMOV], extraRoot: '<Док_ПометкаУдаления>true</Док_ПометкаУдаления>',
    }));
    expect(cancelled).toMatchObject({ action: 'cancelled', found: false });
    expect(await sql('SELECT state, version::text AS version FROM payroll_fss_registries WHERE registry_guid = $1', [G_T]))
      .toEqual([{ state: 'cancelled', version: '5' }]);
    expect((await post(fssXml({ guid: G_T, number: '000000080', version: 4, lines: [AZIMOV] }))).action).toBe('stale');
    expect(await sql('SELECT count(*)::int AS n FROM payroll_fss_payments p JOIN payroll_fss_registries r ON r.id = p.registry_id WHERE r.registry_guid = $1', [G_T]))
      .toEqual([{ n: 0 }]);
    expect((await post(fssXml({ guid: G_T, number: '000000080', version: 6, lines: [AZIMOV] }))).action).toBe('restore');
    expect(await sql('SELECT state FROM payroll_fss_registries WHERE registry_guid = $1', [G_T])).toEqual([{ state: 'active' }]);
  });

  it('две одновременные копии сверх «к выплате» строки 1С — проходит одна; копия копии — та же группа', async () => {
    const registry = await registry70();
    const root = registry.lines_list.find(line => line.employee_id === 1)!;
    const attempts = await Promise.allSettled([1, 2].map(() => copyFssLine({
      registryId: registry.id, fromLineId: root.id, operationId: randomUUID(), expectedRevision: registry.revision,
      fields: fields('5000.00', true), userId: USER,
    })));
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(result => result.status === 'rejected')).toMatchObject({ reason: { status: expect.any(Number) } });
    expect(await listEmployeeFssSalary(1, '2026-09')).toEqual([expect.objectContaining({ amount: '5000.00' })]);
    const after = await registry70();
    const copy = after.lines_list.find(line => line.line_kind === 'copy')!;
    // Свежая ревизия, копия копии на 2 752,61 — сверх лимита 7 752,60; ровно 2 752,60 — можно.
    await expect(copyFssLine({
      registryId: after.id, fromLineId: copy.id, operationId: randomUUID(), expectedRevision: after.revision,
      fields: fields('2752.61', true), userId: USER,
    })).rejects.toMatchObject({ status: 400 });
    const ok = await copyFssLine({
      registryId: after.id, fromLineId: copy.id, operationId: randomUUID(), expectedRevision: after.revision,
      fields: fields('2752.60', true), userId: USER,
    });
    expect(ok.action).toBe('edited');
    expect((await listEmployeeFssSalary(1, '2026-09')).map(line => line.amount).sort()).toEqual(['2752.60', '5000.00']);
    // Строку 1С целиком поверх копий отметить нельзя.
    const fresh = await registry70();
    await expect(editFssLine({
      registryId: fresh.id, lineId: root.id, expectedRevision: fresh.revision,
      fields: fields('7752.60', true, { dateFrom: '2026-09-01', dateTo: '2026-09-06', days: 6, grossCents: 891060, ndflCents: 115800 }),
      userId: USER,
    })).rejects.toMatchObject({ status: 400 });
    // Получатель строки 1С меняется только без галочки.
    await expect(editFssLine({
      registryId: fresh.id, lineId: root.id, expectedRevision: fresh.revision, employeeId: 2,
      fields: fields('7752.60', true, { dateFrom: '2026-09-01', dateTo: '2026-09-06', days: 6, grossCents: 891060, ndflCents: 115800 }),
      userId: USER,
    })).rejects.toMatchObject({ status: 400 });
  });

  it('строка 1С исчезла — копии осиротели без галочки; вернулась — копии не оживают; удалённая карточка — вычета нет', async () => {
    const replaced = await post(fssXml({ guid: G70, version: 2, lines: [AZIMOV, NOBODY] }));
    expect(replaced).toMatchObject({ action: 'replace', warnings: [expect.stringContaining('Агарков')] });
    const registry = await registry70();
    expect(registry.lines_list.filter(line => line.line_kind === 'copy').map(line => [line.orphan, line.reflect_in_salary, line.counted]))
      .toEqual([[true, false, false], [true, false, false]]);
    expect(await listEmployeeFssSalary(1, '2026-09')).toEqual([]);
    // Осиротевшую копию отметить нельзя.
    const orphan = registry.lines_list.find(line => line.orphan)!;
    await expect(editFssLine({
      registryId: registry.id, lineId: orphan.id, expectedRevision: registry.revision, fields: fields('5000.00', true), userId: USER,
    })).rejects.toMatchObject({ status: 400 });

    expect((await post(fssXml({ guid: G70, version: 3, lines: [AGARKOV, AZIMOV, NOBODY] }))).action).toBe('replace');
    const back = await registry70();
    expect(back.lines_list.filter(line => line.line_kind === 'copy').every(line => line.orphan && !line.reflect_in_salary)).toBe(true);
    expect(await listEmployeeFssSalary(1, '2026-09')).toEqual([]);

    // Азимов отмечен, карточку удалили — строка осталась без сотрудника, вычета нет.
    const azimov = back.lines_list.find(line => line.employee_id === 2)!;
    await editFssLine({
      registryId: back.id, lineId: azimov.id, expectedRevision: back.revision,
      fields: fields('7190.20', true, { dateFrom: '2026-09-08', dateTo: '2026-09-12', days: 5, grossCents: 826420, ndflCents: 107400 }),
      userId: USER,
    });
    expect(await listEmployeeFssSalary(2, '2026-09')).toEqual([expect.objectContaining({ amount: '7190.20' })]);
    await sql('DELETE FROM employees WHERE id = 2');
    expect(await sql(`SELECT count(*)::int AS n FROM payroll_fss_payments WHERE reflect_in_salary AND employee_id IS NULL`)).toEqual([{ n: 1 }]);
    expect((await registry70()).reflected_amount).toBe('0.00');
  });

  it('повтор копии после обрыва — та же копия; тот же больничный во втором реестре — нельзя; месяц отражения переносит вычет', async () => {
    const G_SECOND = '73000000-0000-4000-8000-000000000000';
    expect((await post(fssXml({ guid: G_SECOND, number: '000000090', version: 1, lines: [AGARKOV] }))).action).toBe('new');
    const first = await registry70();
    const root = first.lines_list.find(line => line.line_kind === '1c' && line.employee_id === 1)!;
    const operationId = randomUUID();
    const copied = await copyFssLine({
      registryId: first.id, fromLineId: root.id, operationId, expectedRevision: first.revision, fields: fields('2584.20', true),
      userId: USER,
    });
    expect(copied.action).toBe('edited');
    // Повтор той же операции с прежней ревизией (ответ не дошёл) — та же копия, без 409 и без второй копии.
    const replay = await copyFssLine({
      registryId: first.id, fromLineId: root.id, operationId, expectedRevision: first.revision, fields: fields('2584.20', true),
      userId: USER,
    });
    expect(replay).toMatchObject({ action: 'unchanged', line_id: copied.line_id });
    expect(await listEmployeeFssSalary(1, '2026-09')).toEqual([expect.objectContaining({ amount: '2584.20' })]);

    // Тот же ЭЛН и даты у того же сотрудника во втором действующем реестре — отметить нельзя (двойной вычет).
    const [item] = (await listFssRegistries(['2026-09'])).filter(registry => registry.guid === G_SECOND);
    const second = (await getFssRegistry(item.id))!;
    await expect(editFssLine({
      registryId: second.id, lineId: second.lines_list[0].id, expectedRevision: second.revision,
      fields: fields('7752.60', true, { dateFrom: '2026-09-01', dateTo: '2026-09-06', days: 6, grossCents: 891060, ndflCents: 115800 }),
      userId: USER,
    })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('000000070') });
    expect((await getFssRegistry(item.id))!.reflected_amount).toBe('0.00');

    // «Месяц для отражения» → октябрь: вычет уходит из сентября в октябрь.
    const now = await registry70();
    await editFssLine({
      registryId: now.id, lineId: copied.line_id, expectedRevision: now.revision,
      fields: { ...fields('2584.20', true), reflectMonth: '2026-10-01' }, userId: USER,
    });
    expect(await listEmployeeFssSalary(1, '2026-09')).toEqual([]);
    expect(await listEmployeeFssSalary(1, '2026-10')).toEqual([expect.objectContaining({ amount: '2584.20' })]);
  });
});
