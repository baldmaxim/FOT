import { describe, expect, it } from 'vitest';

import type { IPayoutReconcileRow, IPayoutReconcileSummary } from '../services/payroll1cPayoutsService';
import { formatMskDateTime, reconcileRowDoc, reconcileTotals, reconcileVerdict } from './payroll1cReconcile';

const row = (over: Partial<IPayoutReconcileRow> = {}): IPayoutReconcileRow => ({
  status: 'ok', note: '', guid: 'g1', doc_number: '0000-012001', doc_date: '2026-11-05', period_month: '2026-10',
  payment_method: 'Зарплата за месяц', organization_inn: '7736255508', version_1c: '3', version_fot: '3', state_1c: 'active',
  state_fot: 'active', total_1c: '100.10', total_fot: '100.10', lines_1c: 2, lines_fot: 2, lines_amount_1c: '100.10',
  lines_amount_fot: '100.10', received_at: '2026-12-04T07:05:00Z', result: 'unchanged', document_id: 7, revision: 4, origin: 'api',
  removable: false, ...over,
});

const summary = (over: Partial<IPayoutReconcileSummary> = {}): IPayoutReconcileSummary => ({
  sent: 341, sent_amount: '187771012.26', sent_inactive: 8, fot: 341, fot_amount: '187771012.26', not_api: 0, not_api_amount: '0.00',
  statuses: { ok: 349, not_accepted: 0, differs: 0, missing_in_1c: 0, removed: 0, replaced: 1, not_api: 0 },
  parse_errors: 0, last_parse_error_at: null, last_received_at: null, ...over,
});

describe('payroll1cReconcile', () => {
  it('вывод: сходится — число и сумма равны, разбирать нечего; иначе — сколько разобрать', () => {
    expect(reconcileVerdict(summary())).toEqual({ ok: true, text: 'Сходится: расхождений нет' });
    expect(reconcileVerdict(summary({ statuses: { ...summary().statuses, differs: 2, missing_in_1c: 1 } })))
      .toEqual({ ok: false, text: 'Разобрать: 3' });
    expect(reconcileVerdict(summary({ fot_amount: '187771012.27' }))).toMatchObject({ ok: false });
    expect(reconcileVerdict(summary({ sent: 0, sent_inactive: 0 }))).toMatchObject({ ok: false, text: expect.stringContaining('не присылала') });
  });

  it('«Итого»: суммы 1С и ФОТ в копейках; снятая в ФОТ — не в сумме ФОТ', () => {
    const totals = reconcileTotals([row(), row({ lines_amount_1c: '0.20', lines_amount_fot: '0.20' }),
      row({ lines_amount_1c: null, state_fot: 'cancelled', lines_amount_fot: '5.00' })]);
    expect(totals?.export).toEqual({ status: 'Итого', amount_1c: '100.30', amount_fot: '100.30' });
    expect(reconcileTotals([])).toBeNull();
  });

  it('время присылки — по Москве; ведомость для окна — только если она есть в ФОТ', () => {
    expect(formatMskDateTime('2026-12-04T07:05:00Z')).toBe('04.12.26, 10:05');
    expect(formatMskDateTime(null)).toBe('—');
    expect(reconcileRowDoc(row())).toMatchObject({ id: 7, revision: 4, period_month: '2026-10', state: 'active' });
    expect(reconcileRowDoc(row({ document_id: null, origin: null }))).toBeNull();
  });
});
