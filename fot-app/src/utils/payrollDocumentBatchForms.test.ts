import { describe, expect, it } from 'vitest';

import { batchRefusalErrors, batchRowErrors, batchTotal, type IBatchCandidate, type IBatchPick } from './employeeBatch';
import {
  LAST_MONTH_SAME_ROW,
  parsePlannedDeductionBatch,
  plannedDeductionBatchRowErrors,
  parsePlannedSupplementBatch,
  parseStaffDeductionBatch,
} from './payrollDocumentBatchForms';

const worker = (id: number): IBatchCandidate => ({ id, full_name: `Сотрудник ${id}`, department: 'ЛИНИЯ' });
const fired = (id: number, date = '2026-11-15'): IBatchCandidate => ({ ...worker(id), dismissal_date: date });
const pick = (candidate: IBatchCandidate, amount = ''): IBatchPick => ({ candidate, amount });

const NO_VIOLATION = {
  requiresPlaceDate: false, objectId: null, place: '', date: '', legacyEmptyAllowed: false, todayIso: '2026-12-10',
};
const STAFF = {
  commonAmount: '1 500', kindId: 7, subkindId: null, month: '2026-11', violation: NO_VIOLATION, comment: ' Приказ ',
};

describe('parseStaffDeductionBatch', () => {
  it('пустая сумма — «Сумма всем», своя — своя; общие поля — как у удержания на одного', () => {
    expect(parseStaffDeductionBatch({ ...STAFF, picks: [pick(worker(1)), pick(fired(2), '200,5')] })).toEqual({
      ok: true,
      payload: {
        kind_id: 7, subkind_id: null, month: '2026-11',
        violation_object_id: null, violation_place: null, violation_date: null, comment: 'Приказ',
        items: [{ employee_id: 1, amount: 1500 }, { employee_id: 2, amount: 200.5 }],
      },
    });
  });

  it('порядок ошибок: выбор → вид → место → месяц → строки', () => {
    expect(parseStaffDeductionBatch({ ...STAFF, picks: [] })).toMatchObject({ ok: false, field: 'employee' });
    expect(parseStaffDeductionBatch({ ...STAFF, kindId: null, picks: [pick(worker(1))] }))
      .toMatchObject({ ok: false, field: 'kind' });
    expect(parseStaffDeductionBatch({
      ...STAFF, picks: [pick(worker(1))], violation: { ...NO_VIOLATION, requiresPlaceDate: true },
    })).toMatchObject({ ok: false, field: 'object' });
    expect(parseStaffDeductionBatch({ ...STAFF, commonAmount: '', picks: [pick(worker(1)), pick(worker(2))] }))
      .toMatchObject({ ok: false, field: 'amount', message: 'Укажите сумму' });
  });

  it('уволенному — месяц не позже месяца увольнения: ошибка строки, а не сдвиг общего месяца', () => {
    const picks = [pick(worker(1)), pick(fired(2))];
    expect(parseStaffDeductionBatch({ ...STAFF, month: '2026-12', picks }))
      .toMatchObject({ ok: false, field: 'items', message: 'Проверьте сотрудника в списке' });
    expect(parseStaffDeductionBatch({ ...STAFF, month: '2026-11', picks })).toMatchObject({ ok: true });
  });

  it('место и дата нарушения — общие', () => {
    const parsed = parseStaffDeductionBatch({
      ...STAFF,
      picks: [pick(worker(1))],
      violation: { ...NO_VIOLATION, requiresPlaceDate: true, objectId: 'obj-1', place: ' 3 этаж ', date: '2026-12-01' },
    });
    expect(parsed).toMatchObject({
      ok: true,
      payload: { violation_object_id: 'obj-1', violation_place: '3 этаж', violation_date: '2026-12-01' },
    });
  });
});

const PLANNED = {
  commonAmount: '1 000', kindId: 3, subkindId: 4, monthFrom: '2026-12', monthTo: '2027-03', lastMonth: false,
  lastMonthAmount: '', comment: '',
};

describe('parsePlannedDeductionBatch', () => {
  it('период и последний месяц — общие, сумма в месяц — у каждого', () => {
    expect(parsePlannedDeductionBatch({
      ...PLANNED, lastMonth: true, lastMonthAmount: '500', picks: [pick(worker(1)), pick(worker(2), '2 000')],
    })).toEqual({
      ok: true,
      payload: {
        kind_id: 3, subkind_id: 4, month_from: '2026-12', month_to: '2027-03', last_month_amount: 500, comment: null,
        items: [{ employee_id: 1, amount: 1000 }, { employee_id: 2, amount: 2000 }],
      },
    });
  });

  it('бессрочно — month_to null; «Последний месяц» у бессрочного — ошибка «По месяц»', () => {
    expect(parsePlannedDeductionBatch({ ...PLANNED, monthTo: '', picks: [pick(worker(1))] }))
      .toMatchObject({ ok: true, payload: { month_to: null, last_month_amount: null } });
    expect(parsePlannedDeductionBatch({
      ...PLANNED, monthTo: '', lastMonth: true, lastMonthAmount: '5', picks: [pick(worker(1))],
    })).toMatchObject({ ok: false, field: 'month_to' });
  });

  it('своя сумма, равная сумме последнего месяца, — ошибка строки (в копейках)', () => {
    expect([...plannedDeductionBatchRowErrors([pick(worker(1), '500,00'), pick(worker(2))], '1000', '2026-12', 500)])
      .toEqual([[1, LAST_MONTH_SAME_ROW]]);
    expect(parsePlannedDeductionBatch({
      ...PLANNED, lastMonth: true, lastMonthAmount: '500', picks: [pick(worker(1), '500,00'), pick(worker(2))],
    })).toMatchObject({ ok: false, field: 'items' });
  });

  it('уволенному — начало не позже месяца увольнения', () => {
    expect(parsePlannedDeductionBatch({ ...PLANNED, picks: [pick(fired(1))] }))
      .toMatchObject({ ok: false, field: 'items' });
    expect(parsePlannedDeductionBatch({ ...PLANNED, monthFrom: '2026-11', picks: [pick(fired(1))] }))
      .toMatchObject({ ok: true });
  });
});

describe('parsePlannedSupplementBatch', () => {
  const DRAFT = { commonAmount: '3 000', dateFrom: '2026-12-01', dateTo: '', comment: ' за бригаду ' };

  it('даты и комментарий — общие; пусто «по» — бессрочно', () => {
    expect(parsePlannedSupplementBatch({ ...DRAFT, picks: [pick(worker(1)), pick(worker(2), '1 500')] })).toEqual({
      ok: true,
      payload: {
        date_from: '2026-12-01', date_to: null, comment: 'за бригаду',
        items: [{ employee_id: 1, amount: 3000 }, { employee_id: 2, amount: 1500 }],
      },
    });
  });

  it('нет даты начала, «по» раньше «с», сумма с третьим знаком у строки', () => {
    expect(parsePlannedSupplementBatch({ ...DRAFT, dateFrom: '', picks: [pick(worker(1))] }))
      .toMatchObject({ ok: false, field: 'date_from' });
    expect(parsePlannedSupplementBatch({ ...DRAFT, dateTo: '2026-11-30', picks: [pick(worker(1))] }))
      .toMatchObject({ ok: false, field: 'date_to' });
    expect(parsePlannedSupplementBatch({ ...DRAFT, picks: [pick(worker(1), '1,005')] }))
      .toMatchObject({ ok: false, field: 'items' });
  });
});

describe('общие строки пакета', () => {
  it('до первой попытки — без «Укажите сумму», после — с ней', () => {
    const picks = [pick(worker(1)), pick(fired(2))];
    expect([...batchRowErrors(picks, '', p => (p.candidate.dismissal_date ? 'уволен' : null), false)])
      .toEqual([[2, 'уволен']]);
    expect([...batchRowErrors(picks, '', () => null, true)]).toEqual([[1, 'Укажите сумму'], [2, 'Укажите сумму']]);
  });

  it('итог в копейках: 0,1 + 0,2 = 0,30 ровно', () => {
    expect(batchTotal([pick(worker(1), '0,1'), pick(worker(2), '0,2'), pick(worker(3))], '')).toEqual({
      count: 3, cents: 30, missing: 1,
    });
  });

  it('отказ сервера: refusals — причина у каждого; старый ответ — employee_ids с общим текстом', () => {
    expect([...batchRefusalErrors({
      message: 'Проверьте сотрудников в списке: 2',
      details: { refusals: [{ employee_id: 5, code: 'X', error: 'Уволен' }, { employee_id: 6, code: 'Y', error: '' }] },
    })]).toEqual([[5, 'Уволен'], [6, 'Проверьте сотрудников в списке: 2']]);
    expect([...batchRefusalErrors({ message: 'Нет доступа', details: { employee_ids: [9, 'x'] } })])
      .toEqual([[9, 'Нет доступа']]);
    expect(batchRefusalErrors({ message: 'Ошибка' }).size).toBe(0);
  });
});
