import { describe, expect, it } from 'vitest';

import {
  buildPayoutReconcile,
  summarizePayoutReconcile,
  type IReconcileApiState,
  type IReconcileFotDoc,
  type IReconcileReceipt,
} from './payroll-1c-payouts.api-reconcile.rules.js';

// «Сверка с 1С»: последняя присылка против ведомости ФОТ, ведомости ФОТ без присылки, итог месяца.

const receipt = (over: Partial<IReconcileReceipt> = {}): IReconcileReceipt => ({
  guid: 'g1', receivedAt: '2026-12-04 10:00:00+03', kind: 'payouts', docNumber: '101', docDate: '2026-11-05', periodMonth: '2026-10',
  organizationInn: '7700000001', paymentMethod: 'Зарплата за месяц', version: 3, inactiveReason: null, totalCents: 150000,
  lines: 2, linesCents: 150000, result: 'unchanged', message: null, ...over,
});
const activeState = (version = 3): IReconcileApiState => ({ version, state: 'active', cancelSource: null });
const doc = (over: Partial<IReconcileFotDoc> = {}): IReconcileFotDoc => ({
  id: 1, guid: 'g1', docNumber: '101', docDate: '2026-11-05', periodMonth: '2026-10', organizationInn: '7700000001',
  paymentMethod: 'Зарплата за месяц', origin: 'api', revision: 4, apiState: activeState(), totalCents: 150000, lines: 2,
  linesCents: 150000, lines1c: 2, keyCents: 150000, addedLines: 0, editedLines: 0, supersededLines: 0, ...over,
});
const build = (receipts: IReconcileReceipt[], docs: IReconcileFotDoc[], since: string | null = '2026-12-04') => buildPayoutReconcile({
  receipts, docs, since, month: '2026-10', sentInns: new Set(receipts.map(item => item.organizationInn ?? '')),
  states: new Map(docs.filter(item => item.guid && item.apiState).map(item => [item.guid as string, item.apiState as IReconcileApiState])),
});

describe('payroll-1c-payouts.api-reconcile.rules', () => {
  it('совпадает: версия, итог, строки; правка строк в ФОТ без смены суммы — пояснение', () => {
    expect(build([receipt()], [doc()])).toMatchObject([{ status: 'ok', note: '', total_1c: '1500.00', total_fot: '1500.00', removable: false }]);
    const [row] = build([receipt()], [doc({ editedLines: 2, addedLines: 1, lines: 3 })]);
    expect(row).toMatchObject({ status: 'ok', note: 'исправлено строк в ФОТ: 2, добавлено в ФОТ: 1 — сумма та же' });
  });

  it('расходится: версия, итог, число и сумма строк; сумма исправлена в «Ведомостях 1С»', () => {
    const [row] = build([receipt({ version: 4, result: 'replace' })], [doc({ totalCents: 150100, lines1c: 1, linesCents: 150100, keyCents: 150100 })]);
    expect(row.status).toBe('differs');
    expect(row.note).toBe('версия: 1С 4, ФОТ 3; итог: 1С 1 500,00, ФОТ 1 501,00; строк: 1С 2, ФОТ 1; Σ строк: 1С 1 500,00, ФОТ 1 501,00');
    const [edited] = build([receipt()], [doc({ linesCents: 140000 })]);
    expect(edited).toMatchObject({ status: 'differs', note: 'Σ строк: 1С 1 500,00, ФОТ 1 400,00 — исправлена в «Ведомостях 1С»' });
  });

  it('не принята: отказ пакета и ФОТ отличается; отказ, но ФОТ тот же — совпадает с пояснением', () => {
    const [rejected] = build([receipt({ version: 4, result: 'revision_conflict', message: 'версия 4 уже принята с другим содержимым' })], [doc()]);
    expect(rejected).toMatchObject({ status: 'not_accepted', note: 'версия 4 уже принята с другим содержимым; версия: 1С 4, ФОТ 3' });
    const [same] = build([receipt({ result: 'rejected', message: 'пакет не принят: конфликт' })], [doc()]);
    expect(same).toMatchObject({ status: 'ok' });
    expect(same.note).toContain('не принята');
  });

  it('пометка удаления, не проведена, отмена — совпадает со снятой; со снятой надгробием без ведомости — тоже', () => {
    const cancelled: IReconcileApiState = { version: 3, state: 'cancelled', cancelSource: '1c' };
    expect(build([receipt({ inactiveReason: 'deletion_mark', totalCents: null, lines: null, linesCents: null, result: 'cancelled' })],
      [doc({ apiState: cancelled, lines: 0, linesCents: 0, lines1c: 0, keyCents: 0 })])).toMatchObject([{ status: 'ok', state_1c: 'deletion_mark', state_fot: 'cancelled' }]);
    const tomb = buildPayoutReconcile({
      receipts: [receipt({ kind: 'cancel', docNumber: null, docDate: null, periodMonth: null, organizationInn: null, totalCents: null, lines: null, linesCents: null, result: 'cancelled' })],
      docs: [], states: new Map([['g1', cancelled]]), sentInns: new Set(), since: null, month: '2026-10',
    });
    expect(tomb).toMatchObject([{ status: 'ok', state_1c: 'cancel', state_fot: 'cancelled', document_id: null }]);
    // 1С прислала действующей, а в ФОТ снята — расходится.
    expect(build([receipt({ result: 'stale' })], [doc({ apiState: cancelled, lines: 0, linesCents: 0, lines1c: 0, keyCents: 0 })]))
      .toMatchObject([{ status: 'differs', note: '1С: действует, ФОТ: снята' }]);
    expect(build([receipt({ result: 'new' })], [])).toMatchObject([{ status: 'differs', note: 'в ФОТ нет ведомости' }]);
  });

  it('без присылки: «1С не прислала» (снять можно), «не по API», снятая, «ЗП к выплате» и бригада', () => {
    const rows = build([receipt({ guid: 'g2', docNumber: '102' })], [
      doc({ id: 2, guid: 'g2', docNumber: '102' }),
      doc({ id: 3, guid: 'g3', docNumber: '103' }),
      doc({ id: 4, guid: 'g4', docNumber: '104', organizationInn: '7700000009' }),
      doc({ id: 5, guid: 'g5', docNumber: '105', apiState: { version: 1, state: 'cancelled', cancelSource: 'fot' }, lines: 0, linesCents: 0 }),
      doc({ id: 6, guid: 'g6', docNumber: '0000000403', origin: 'to_pay', apiState: null, lines: 0, linesCents: 0, supersededLines: 9 }),
      doc({ id: 7, guid: 'g7', docNumber: 'Б-1', origin: 'brigade_sheet', apiState: null }),
      doc({ id: 8, guid: 'g8', docNumber: '108', origin: 'file', apiState: null }),
    ]);
    const byId = new Map(rows.map(row => [row.document_id, row]));
    expect(byId.get(2)).toMatchObject({ status: 'ok' });
    expect(byId.get(3)).toMatchObject({ status: 'missing_in_1c', removable: true, note: '1С не присылала с 04.12.2026' });
    expect(byId.get(4)).toMatchObject({ status: 'not_api', removable: false });
    expect(byId.get(5)).toMatchObject({ status: 'removed', note: 'снята в ФОТ — нет в 1С; 1С не присылала с 04.12.2026' });
    expect(byId.get(6)).toMatchObject({ status: 'replaced' });
    expect(byId.get(7)).toMatchObject({ status: 'not_api' });
    expect(byId.get(8)).toMatchObject({ status: 'missing_in_1c', removable: false });
    // Порядок: сначала то, что разобрать.
    expect(rows.map(row => row.status)).toEqual(['missing_in_1c', 'missing_in_1c', 'ok', 'removed', 'replaced', 'not_api', 'not_api']);
    // Без даты «присланы с» снимать нельзя: неизвестно, отправила ли 1С месяц целиком.
    const [noSince] = build([receipt({ guid: 'g2', docNumber: '102' })], [doc({ id: 3, guid: 'g3', docNumber: '103' })], null)
      .filter(row => row.document_id === 3);
    expect(noSince).toMatchObject({ status: 'missing_in_1c', removable: false, note: expect.stringContaining('«Присланы с»') });
  });

  it('ведомость другого месяца без пары — не в сверку; пара по номеру и дате — только с ведомостью не из API', () => {
    expect(build([receipt({ periodMonth: '2026-11' })], [])).toEqual([]);
    const [row] = build([receipt({ result: 'duplicate_conflict', message: 'номер и дата — у другой' })],
      [doc({ guid: 'gF', origin: 'file', apiState: null })]);
    expect(row).toMatchObject({ status: 'not_accepted', document_id: 1 });
    // «Уже загружена»: ведомость бригады под своим ГУИДом — пара по номеру (и прежнему номеру до правки), без версии и строк.
    const brigade = doc({ guid: 'gB', origin: 'brigade_sheet', apiState: null, lines: 5, lines1c: 5, linesCents: 150000 });
    expect(build([receipt({ result: 'already_loaded' })], [brigade])).toMatchObject([{ status: 'ok', document_id: 1, version_fot: null }]);
    const renamed = { ...brigade, docNumber: 'Б-101', sourceDocNumber: '101', sourceDocDate: '2026-11-05', sourceOrganizationInn: '7700000001' };
    expect(build([receipt({ result: 'already_loaded' })], [renamed])).toMatchObject([{ status: 'ok', document_id: 1 }]);
    // Тот же номер у ведомости API под другим ГУИДом — не пара: у неё своя строка.
    const rows = build([receipt({ guid: 'g9', result: 'duplicate_conflict', message: 'под другим ГУИДом' })], [doc()]);
    expect(rows.map(item => [item.guid, item.document_id, item.status])).toEqual([['g9', null, 'not_accepted'], ['g1', 1, 'missing_in_1c']]);
  });

  it('итог: 1С прислала N на сумму — в ФОТ N на сумму; «не по API» и заменённая — отдельно', () => {
    const rows = build([receipt(), receipt({ guid: 'g2', docNumber: '102', inactiveReason: 'unposted', totalCents: null, lines: null, linesCents: null, result: 'cancelled' })], [
      doc(),
      doc({ id: 2, guid: 'g2', docNumber: '102', apiState: { version: 3, state: 'cancelled', cancelSource: '1c' }, lines: 0, linesCents: 0 }),
      doc({ id: 6, guid: 'g6', docNumber: '0000000403', origin: 'to_pay', apiState: null, lines: 0, linesCents: 0, supersededLines: 9 }),
      doc({ id: 7, guid: 'g7', docNumber: 'Б-1', origin: 'brigade_sheet', apiState: null, linesCents: 5000 }),
    ]);
    const summary = summarizePayoutReconcile(rows, { parseErrors: 1, lastParseErrorAt: '2026-12-04 09:00:00+03' });
    expect(summary).toMatchObject({
      sent: 1, sent_amount: '1500.00', sent_inactive: 1, fot: 1, fot_amount: '1500.00', not_api: 1, not_api_amount: '50.00', parse_errors: 1,
    });
    expect(summary.statuses).toMatchObject({ ok: 2, replaced: 1, not_api: 1, differs: 0 });
  });
});
