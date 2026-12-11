import { describe, expect, it } from 'vitest';

import type { IFssLine } from './payroll-fss.parser.js';
import {
  decideFssPost,
  fssDatesOverlap,
  fssGroupOverLimit,
  fssLineKey,
  fssSameSickLeave,
  planFssReplace,
  type IFssLineTarget,
  type IFssStoredLine,
  type IFssStoredRegistry,
} from './payroll-fss.rules.js';

// Реестры ФСС (миграция 411): версии из 1С и перенос решений бухгалтера на новую версию. Главное правило — новая
// версия сама не включает и не увеличивает вычет из зарплаты.

const stored = (over: Partial<IFssStoredRegistry> = {}): IFssStoredRegistry => ({
  id: 1, guid: 'g-1', docNumber: '000000072', docDate: '2026-11-30', periodMonth: '2026-11-01', organizationInn: '7736255508',
  origin: 'api', version: 5, apiHash: 'h5', state: 'active', revision: 3, ...over,
});

describe('decideFssPost — версии реестра', () => {
  const decide = (byGuid: IFssStoredRegistry | null, version: number | null, apiHash = 'h-new', inactive: 'deletion_mark' | null = null,
    byNumber: IFssStoredRegistry | null = null) => decideFssPost({ byGuid, byNumber, version, apiHash, inactive });

  it('новый реестр; новый снятый — «надгробие» с версией', () => {
    expect(decide(null, 1)).toEqual({ kind: 'apply', action: 'new' });
    expect(decide(null, 1, 'h', 'deletion_mark')).toEqual({ kind: 'tombstone' });
  });

  it('тот же номер и дата под другим ГУИДом — 409 duplicate_conflict', () => {
    expect(decide(null, 1, 'h', null, stored({ guid: 'g-2' }))).toMatchObject({ kind: 'conflict', code: 'duplicate_conflict' });
  });

  it('реестр из файла (356) — под API: adopt, снятый — cancel с adopt', () => {
    expect(decide(stored({ origin: 'file', version: null }), 1)).toEqual({ kind: 'apply', action: 'adopt' });
    expect(decide(stored({ origin: 'file', version: null }), 1, 'h', 'deletion_mark')).toEqual({ kind: 'cancel', adopt: true });
  });

  it('старая версия — stale; та же с тем же содержимым — unchanged; с другим — 409', () => {
    expect(decide(stored(), 4)).toEqual({ kind: 'skip', action: 'stale', warning: null });
    expect(decide(stored(), 5, 'h5')).toEqual({ kind: 'skip', action: 'unchanged', warning: null });
    expect(decide(stored(), 5, 'other')).toMatchObject({ kind: 'conflict', code: 'revision_conflict' });
  });

  it('новее: другое содержимое — replace, то же — только версия', () => {
    expect(decide(stored(), 6)).toEqual({ kind: 'apply', action: 'replace' });
    expect(decide(stored(), 6, 'h5')).toEqual({ kind: 'version_only' });
  });

  it('снятие и возврат: новая снятая — cancel, снятый уже — только версия, новая действующая — restore', () => {
    expect(decide(stored(), 6, 'h', 'deletion_mark')).toEqual({ kind: 'cancel', adopt: false });
    expect(decide(stored({ state: 'cancelled' }), 6, 'h', 'deletion_mark')).toEqual({ kind: 'version_only' });
    expect(decide(stored({ state: 'cancelled' }), 6)).toEqual({ kind: 'apply', action: 'restore' });
  });

  it('снят этой же версией: повтор снятия — unchanged; действующая той же версии не оживляет — stale с предупреждением', () => {
    expect(decide(stored({ state: 'cancelled' }), 5, 'h', 'deletion_mark')).toEqual({ kind: 'skip', action: 'unchanged', warning: null });
    const late = decide(stored({ state: 'cancelled' }), 5);
    expect(late).toMatchObject({ kind: 'skip', action: 'stale' });
    expect((late as { warning: string }).warning).toMatch(/больше 5/);
  });

  it('надгробие: опоздавшая старая версия его не оживляет', () => {
    expect(decide(stored({ state: 'cancelled', version: 7 }), 6)).toEqual({ kind: 'skip', action: 'stale', warning: null });
  });

  it('dry_run без версии — как новее сохранённой', () => {
    expect(decide(stored(), null)).toEqual({ kind: 'apply', action: 'replace' });
  });
});

const ID_ALL = '11111111-1111-4111-8111-111111111111';
const line = (over: Partial<IFssLine> = {}): IFssLine => ({
  lineNo: 1, fullName: 'Агарков Андрей Эдуардович', personIdAll: ID_ALL, idFot: null,
  sickLeaveDoc: 'Больничный лист 0000-000400 от 31.10.2026', sickLeaveNumber: '910000000001', reason: 'ОбщееЗаболевание',
  dateFrom: '2026-10-31', dateTo: '2026-11-05', days: 6, grossCents: 891060, ndflCents: 115800, amountCents: 775260, ...over,
});
const target = (employeeId: number | null = 10): IFssLineTarget => ({ employeeId, reason: 'по id_all', warning: null });

const storedLine = (over: Partial<IFssStoredLine> = {}): IFssStoredLine => {
  const base = line();
  const values = {
    dateFrom: base.dateFrom, dateTo: base.dateTo, days: base.days,
    grossCents: base.grossCents, ndflCents: base.ndflCents, amountCents: base.amountCents,
  };
  return {
    id: 100, lineNo: 1, kind: '1c', rootLineId: null, fullName: base.fullName, personIdAll: base.personIdAll, idFot: null,
    sickLeaveDoc: base.sickLeaveDoc, sickLeaveNumber: base.sickLeaveNumber, reason: base.reason,
    source: values, work: values, employeeId: 10, employeeManual: false, reflect: false, reflectMonth: '2026-11-01', ...over,
  };
};
const copyOf = (root: IFssStoredLine, over: Partial<IFssStoredLine> = {}): IFssStoredLine => ({
  ...root, id: 200, lineNo: 2, kind: 'copy', rootLineId: root.id, source: null,
  work: { ...root.work, days: 2, grossCents: 297020, ndflCents: 38600, amountCents: 258420 }, reflect: true, ...over,
});

const plan = (storedLines: IFssStoredLine[], lines: IFssLine[], targets = lines.map(() => target())) => planFssReplace({
  stored: storedLines, lines, targets, oldPeriod: '2026-11-01', newPeriod: '2026-11-01',
});

describe('planFssReplace — решения ФОТ на новой версии', () => {
  it('строка та же — галочка, месяц, правки и копии остаются, предупреждений нет', () => {
    const root = storedLine({ reflect: true, reflectMonth: '2026-12-01', work: { ...storedLine().work, amountCents: 500000 } });
    const copy = copyOf(root);
    const result = plan([root, copy], [line({ lineNo: 3 })]);
    expect(result.updates).toEqual([expect.objectContaining({
      id: 100, reflect: true, reflectMonth: '2026-12-01', work: root.work, employeeId: 10,
    })]);
    expect(result).toMatchObject({ inserts: [], deletes: [], untickCopies: [], copyEmployees: [], warnings: [] });
  });

  it('сумма строки с галочкой выросла 3 000 → 9 000 — значения 1С, галочки строки и копий сняты, ⚠', () => {
    const small = { amountCents: 300000, grossCents: 344800, ndflCents: 44800 };
    const root = storedLine({ reflect: true, source: { ...storedLine().work, ...small }, work: { ...storedLine().work, ...small } });
    const copy = copyOf(root);
    const result = plan([root, copy], [line({ amountCents: 900000, grossCents: 1034500, ndflCents: 134500 })]);
    expect(result.updates[0]).toMatchObject({ id: 100, reflect: false, work: expect.objectContaining({ amountCents: 900000 }) });
    expect(result.untickCopies).toEqual([200]);
    expect(result.warnings).toEqual([expect.stringMatching(/суммы.*галочки .* сняты/)]);
  });

  it('строки 1С больше нет — удаляется, отмеченная копия без галочки остаётся для истории, ⚠', () => {
    const root = storedLine();
    const copy = copyOf(root);
    const result = plan([root, copy], [line({ personIdAll: null, fullName: 'Другой Человек' })]);
    expect(result.deletes).toEqual([100]);
    expect(result.untickCopies).toEqual([200]);
    expect(result.inserts).toHaveLength(1);
    expect(result.warnings).toEqual([expect.stringMatching(/больше нет в реестре 1С/)]);
  });

  it('две похожие строки (один ключ) — пару не найти: старые удаляются, новые вставляются без галочек', () => {
    const first = storedLine({ id: 100, reflect: true });
    const second = storedLine({ id: 101, lineNo: 2 });
    const result = plan([first, second], [line({ lineNo: 1 }), line({ lineNo: 2 })]);
    expect(result.deletes.sort()).toEqual([100, 101]);
    expect(result.inserts).toHaveLength(2);
    expect(result.updates).toEqual([]);
    expect(result.warnings).toEqual([expect.stringMatching(/однозначно сопоставить/)]);
  });

  it('без ЭЛН и дат ключ — физлицо и «Больничный лист»: другой лист — другая строка', () => {
    const root = storedLine({ sickLeaveNumber: null, source: { ...storedLine().work, dateFrom: null, dateTo: null } });
    const sameDoc = line({ sickLeaveNumber: null, dateFrom: null, dateTo: null });
    expect(plan([root], [sameDoc]).updates).toHaveLength(1);
    const otherDoc = line({ sickLeaveNumber: null, dateFrom: null, dateTo: null, sickLeaveDoc: 'Больничный лист 0000-000401 от 01.11.2026' });
    expect(plan([root], [otherDoc]).deletes).toEqual([100]);
  });

  it('получатель: ID_FOT главнее; без него — выбранный вручную; сменился — копии следуют, галочки сняты', () => {
    const manual = storedLine({ employeeId: 77, employeeManual: true, reflect: true });
    const kept = plan([manual], [line()], [target(10)]);
    expect(kept.updates[0]).toMatchObject({ employeeId: 77, employeeManual: true, reflect: true });

    const root = storedLine({ reflect: true });
    const copy = copyOf(root);
    const moved = plan([root, copy], [line({ idFot: 55 })], [target(55)]);
    expect(moved.updates[0]).toMatchObject({ employeeId: 55, reflect: false });
    expect(moved.copyEmployees).toEqual([{ id: 200, employeeId: 55 }]);
    expect(moved.untickCopies).toEqual([200]);
    expect(moved.warnings).toEqual([expect.stringMatching(/получатель/)]);
  });

  it('без галочки месяц отражения на периоде реестра переезжает с периодом', () => {
    const root = storedLine({ reflectMonth: '2026-11-01' });
    const result = planFssReplace({
      stored: [root], lines: [line()], targets: [target()], oldPeriod: '2026-11-01', newPeriod: '2026-12-01',
    });
    expect(result.updates[0].reflectMonth).toBe('2026-12-01');
  });

  it('ключ строки — физлицо, лист, ЭЛН, даты', () => {
    expect(fssLineKey(line())).toBe(`${ID_ALL}|Больничный лист 0000-000400 от 31.10.2026|910000000001|2026-10-31|2026-11-05`);
    expect(fssLineKey(line({ personIdAll: null, fullName: 'Ёлкин  Иван' }))).toMatch(/^name:елкин иван\|/);
  });
});

describe('лимит группы и тот же больничный', () => {
  it('отмечено больше «к выплате» строки 1С — превышение; ровно — можно', () => {
    expect(fssGroupOverLimit(775260, [258420, 516840])).toBe(false);
    expect(fssGroupOverLimit(775260, [258420, 516841])).toBe(true);
  });

  it('тот же больничный: тот же документ или тот же ЭЛН с пересечением дат', () => {
    const a = { sickLeaveDoc: 'Л1', sickLeaveNumber: 'E1', dateFrom: '2026-11-01', dateTo: '2026-11-10' };
    expect(fssSameSickLeave(a, { ...a, sickLeaveNumber: 'E2', dateFrom: null, dateTo: null })).toBe(true);
    expect(fssSameSickLeave(a, { ...a, sickLeaveDoc: 'Л2', dateFrom: '2026-11-10', dateTo: '2026-11-20' })).toBe(true);
    // Долгий больничный частями: тот же ЭЛН, даты не пересекаются — разные выплаты.
    expect(fssSameSickLeave(a, { ...a, sickLeaveDoc: 'Л2', dateFrom: '2026-11-11', dateTo: '2026-11-20' })).toBe(false);
    expect(fssDatesOverlap({ dateFrom: null, dateTo: null }, a)).toBe(false);
  });
});
