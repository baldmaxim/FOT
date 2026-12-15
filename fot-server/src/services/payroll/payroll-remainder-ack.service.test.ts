import { describe, expect, it } from 'vitest';

// Решение по подтверждению 1С (394) при «Блокировке премии» (420): по строке без блока (diagnostics.open), отказ — со
// строкой, которую 1С видит сейчас. Сквозной путь с БД — payroll-remainder-1c.pg.test.ts.
import { decideRemainderAcks } from './payroll-remainder-ack.service.js';
import type { IRemainderApiRow, IRemainderDiagnostics, IRemainderPage } from './payroll-remainder-1c.service.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const SHUT = 'c'.repeat(64);
const DOC = '9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a';

const row = (over: Partial<IRemainderApiRow>): IRemainderApiRow => ({
  employee_id: 11,
  id_all: null,
  full_name: 'Блокова Анна',
  organization: null,
  timesheet_object: null,
  month: '2026-10',
  ready: true,
  reasons: [],
  remainder: '60000.00',
  content_hash: A,
  export_state: 'ready',
  last_export: null,
  counted_payouts: [],
  counted_fss: [],
  counted_deductions: [],
  ...over,
} as IRemainderApiRow);

const page = (apiRow: IRemainderApiRow, open?: IRemainderDiagnostics['open']): IRemainderPage => ({
  rows: [apiRow],
  diagnostics: new Map([[apiRow.employee_id, {
    net: '60000.00', paid: '0.00', fss: '0.00', deductions_1c: '0.00', payouts: [], ...(open ? { open } : {}),
  }]]),
  snapshotAt: '2026-12-15T10:00:00Z',
  unmatched: [],
  nextAfterId: null,
});

const shut = row({ ready: false, reasons: ['payment_blocked'], remainder: null, content_hash: SHUT, export_state: 'not_ready' });

describe('decideRemainderAcks — «Блокировка премии» (420)', () => {
  it('без блока — как было: тот же хеш и остаток принимаются', () => {
    const { accept, rejected } = decideRemainderAcks([{ employee_id: 11, remainder: '60000.00', content_hash: A }], page(row({})), DOC);
    expect(rejected).toEqual([]);
    expect(accept).toEqual([expect.objectContaining({ employee_id: 11, remainder: '60000.00', content_hash: A })]);
  });

  it('взято до блока, суммы те же — принимается по строке без блока: записываются её остаток и хеш', () => {
    const { accept, rejected } = decideRemainderAcks(
      [{ employee_id: 11, remainder: '60000.00', content_hash: A }],
      page(shut, { ready: true, remainder: '60000.00', content_hash: A }),
      DOC,
    );
    expect(rejected).toEqual([]);
    expect(accept).toEqual([{
      employee_id: 11, remainder: '60000.00', net: '60000.00', paid: '0.00', fss: '0.00', deductions_1c: '0.00', content_hash: A,
    }]);
  });

  it('суммы изменились до B — отказ changed со строкой, которую 1С видит: без суммы, payment_blocked', () => {
    const { accept, rejected } = decideRemainderAcks(
      [{ employee_id: 11, remainder: '60000.00', content_hash: A }],
      page({ ...shut, export_state: 'changed' }, { ready: true, remainder: '70000.00', content_hash: B }),
      DOC,
    );
    expect(accept).toEqual([]);
    expect(rejected).toEqual([{
      employee_id: 11, code: 'changed', remainder: null, reasons: ['payment_blocked'], content_hash: SHUT, export_state: 'changed',
    }]);
    expect(JSON.stringify(rejected)).not.toContain('70000');
    expect(JSON.stringify(rejected)).not.toContain(B);
  });

  it('хеш заблокированной строки — не подтверждение: changed (у строки без блока он другой)', () => {
    const { accept, rejected } = decideRemainderAcks(
      [{ employee_id: 11, remainder: '60000.00', content_hash: SHUT }],
      page(shut, { ready: true, remainder: '60000.00', content_hash: A }),
      DOC,
    );
    expect(accept).toEqual([]);
    expect(rejected).toEqual([expect.objectContaining({ code: 'changed', remainder: null, reasons: ['payment_blocked'] })]);
  });
});
