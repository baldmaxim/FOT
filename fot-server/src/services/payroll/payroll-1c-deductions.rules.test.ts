import { describe, expect, it } from 'vitest';

import {
  centsOfMoney,
  centsToMoney,
  decideDeductionSnapshot,
  decideEmployeeMessage,
  deductionSnapshotHash,
  evaluateDeductionMonth,
  parseDeductionEmployeeMessage,
  parseDeductionSnapshot,
  sameDeductionPerson,
  type IDeductionLineFacts,
  type IDeductionMonthContext,
} from './payroll-1c-deductions.rules.js';

const SU10 = '7736255508';
const SM = '7705794997';
const ID_ALL = '1b6f2c1e-3a4d-11ef-9a6b-005056a1b2c3';

const row = (over: Record<string, unknown> = {}) => ({
  employee: { employee_id: 1544, id_all: ID_ALL, full_name: 'Иванов Иван Иванович' },
  kind: 'loan_repayment',
  source: 'salary',
  amount: '30000.00',
  ...over,
});
const body = (over: Record<string, unknown> = {}) => ({
  organization_inn: SU10, month: '2026-11', version: 5, rows: [row()], ...over,
});

describe('деньги в копейках', () => {
  it('строка ↔ копейки, минус и короткая дробь', () => {
    expect(centsOfMoney('30000.00')).toBe(3_000_000);
    expect(centsOfMoney('-10875.50')).toBe(-1_087_550);
    expect(centsOfMoney('0.1')).toBe(10);
    expect(centsOfMoney('7')).toBe(700);
    expect(centsToMoney(-1_087_550)).toBe('-10875.50');
    expect(centsToMoney(5)).toBe('0.05');
  });
});

describe('parseDeductionSnapshot', () => {
  it('годный снимок: код физлица в нижнем регистре, хеш, версия', () => {
    const { snapshot, errors } = parseDeductionSnapshot(body({ rows: [row({ employee: { employee_id: null, id_all: ID_ALL.toUpperCase() } })] }));
    expect(errors).toEqual([]);
    expect(snapshot).toMatchObject({ organizationInn: SU10, month: '2026-11', version: 5, zeroRows: 0 });
    expect(snapshot?.rows[0]).toMatchObject({ index: 0, employeeId: null, idAll: ID_ALL, kind: 'loan_repayment', cents: 3_000_000 });
    expect(snapshot?.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('пустой rows — снимок «удержаний нет», не ошибка', () => {
    const { snapshot, errors } = parseDeductionSnapshot(body({ rows: [] }));
    expect(errors).toEqual([]);
    expect(snapshot?.rows).toEqual([]);
  });

  it('нулевые строки отбрасываются и считаются, сторно (минус) принимается', () => {
    const { snapshot } = parseDeductionSnapshot(body({ rows: [row({ amount: '0.00' }), row({ amount: '-500.00', kind: 'bank_fees' })] }));
    expect(snapshot?.zeroRows).toBe(1);
    expect(snapshot?.rows).toHaveLength(1);
    expect(snapshot?.rows[0]).toMatchObject({ index: 1, kind: 'bank_fees', cents: -50_000 });
  });

  it('чужой ИНН, месяц, версия, вид, документ, сумма — все ошибки сразу, с путём', () => {
    const { snapshot, errors } = parseDeductionSnapshot({
      organization_inn: '7700000000', month: '2026-13', version: 0,
      rows: [row({ kind: 'alimony', source: 'payroll', amount: '100.5' }), row({ employee: { employee_id: null, id_all: null } })],
    });
    expect(snapshot).toBeNull();
    expect(errors.map(error => error.path)).toEqual([
      'organization_inn', 'month', 'version', 'rows[0].kind', 'rows[0].source', 'rows[0].amount', 'rows[1].employee',
    ]);
  });

  it('версия — безопасное целое; дробная и строкой не принимаются', () => {
    expect(parseDeductionSnapshot(body({ version: Number.MAX_SAFE_INTEGER })).errors).toEqual([]);
    expect(parseDeductionSnapshot(body({ version: 1.5 })).errors[0]?.path).toBe('version');
    expect(parseDeductionSnapshot(body({ version: '5' })).errors[0]?.path).toBe('version');
  });

  it('предел строки и суммы сотрудника — 10 000 000,00 по модулю', () => {
    expect(parseDeductionSnapshot(body({ rows: [row({ amount: '10000000.01' })] })).errors[0]?.path).toBe('rows[0].amount');
    const split = parseDeductionSnapshot(body({ rows: [row({ amount: '6000000.00' }), row({ amount: '6000000.00', kind: 'third_party' })] }));
    expect(split.snapshot).toBeNull();
    expect(split.errors[0]?.path).toBe('rows');
  });

  it('больше 5000 строк — ошибка rows', () => {
    const rows = Array.from({ length: 5001 }, () => row());
    expect(parseDeductionSnapshot(body({ rows })).errors.some(error => error.path === 'rows')).toBe(true);
  });
});

describe('хеш снимка и версии', () => {
  it('перестановка строк — тот же хеш; другая сумма — другой', () => {
    const a = parseDeductionSnapshot(body({ rows: [row(), row({ kind: 'writ_deduction', amount: '10875.00' })] })).snapshot!;
    const b = parseDeductionSnapshot(body({ rows: [row({ kind: 'writ_deduction', amount: '10875.00' }), row()] })).snapshot!;
    const c = parseDeductionSnapshot(body({ rows: [row(), row({ kind: 'writ_deduction', amount: '10875.01' })] })).snapshot!;
    expect(a.contentHash).toBe(b.contentHash);
    expect(a.contentHash).not.toBe(c.contentHash);
    expect(deductionSnapshotHash({ ...a, organizationInn: SM })).not.toBe(a.contentHash);
  });

  it('new / unchanged / revision_conflict / replaced / stale', () => {
    const incoming = { version: 5, contentHash: 'h5' };
    expect(decideDeductionSnapshot(null, incoming)).toBe('new');
    expect(decideDeductionSnapshot({ version: 5, contentHash: 'h5' }, incoming)).toBe('unchanged');
    expect(decideDeductionSnapshot({ version: 5, contentHash: 'other' }, incoming)).toBe('revision_conflict');
    expect(decideDeductionSnapshot({ version: 4, contentHash: 'h4' }, incoming)).toBe('replaced');
    expect(decideDeductionSnapshot({ version: 6, contentHash: 'h6' }, incoming)).toBe('stale');
  });
});

describe('по одному сотруднику (423)', () => {
  const person = { employee_id: 1544, id_all: ID_ALL.toUpperCase(), full_name: 'Иванов Иван Иванович' };
  const line = (over: Record<string, unknown> = {}) => ({ kind: 'loan_repayment', source: 'salary', amount: '25000.00', ...over });
  const message = (over: Record<string, unknown> = {}) => ({
    organization_inn: SU10, month: '2026-11', version: 12, employee: person, rows: [line(), line({ kind: 'writ_deduction', source: 'bonus', amount: '5000.00' })],
    ...over,
  });

  it('годное сообщение: сотрудник в каждой строке, код физлица в нижнем регистре, нулевые отброшены', () => {
    const { message: parsed, errors } = parseDeductionEmployeeMessage(message({ rows: [line(), line({ amount: '0.00' })] }));
    expect(errors).toEqual([]);
    expect(parsed).toMatchObject({
      organizationInn: SU10, month: '2026-11', version: 12, zeroRows: 1,
      employee: { employeeId: 1544, idAll: ID_ALL, fullName: 'Иванов Иван Иванович' },
    });
    expect(parsed?.rows).toEqual([{ index: 0, employeeId: 1544, idAll: ID_ALL, fullName: 'Иванов Иван Иванович', kind: 'loan_repayment', source: 'salary', cents: 2_500_000 }]);
  });

  it('rows: [] — удержаний у сотрудника нет, не ошибка', () => {
    const { message: parsed, errors } = parseDeductionEmployeeMessage(message({ rows: [] }));
    expect(errors).toEqual([]);
    expect(parsed?.rows).toEqual([]);
  });

  it('нет сотрудника, сотрудник в строке, неверные поля — все ошибки сразу', () => {
    const { message: parsed, errors } = parseDeductionEmployeeMessage({
      organization_inn: SU10, month: '2026-11', version: 1, employee: { employee_id: null, id_all: null },
      rows: [{ ...line(), employee: person }, line({ amount: '1.5' })],
    });
    expect(parsed).toBeNull();
    expect(errors.map(error => error.path)).toEqual(['employee', 'rows[0].employee', 'rows[1].amount']);
    expect(parseDeductionEmployeeMessage(message({ employee: undefined })).errors.map(error => error.path)).toEqual(['employee']);
    expect(parseDeductionEmployeeMessage(message({ rows: undefined })).errors.map(error => error.path)).toEqual(['rows']);
  });

  it('сумма сотрудника за месяц — до 10 000 000,00 по модулю', () => {
    const { errors } = parseDeductionEmployeeMessage(message({ rows: [line({ amount: '6000000.00' }), line({ amount: '6000000.00', kind: 'bank_fees' })] }));
    expect(errors.map(error => error.path)).toEqual(['rows']);
  });

  it('хеш: перестановка строк и версия — тот же; другая сумма, сотрудник, месяц — другой', () => {
    const hash = (over: Record<string, unknown> = {}) => parseDeductionEmployeeMessage(message(over)).message!.contentHash;
    const base = hash();
    expect(hash({ rows: [line({ kind: 'writ_deduction', source: 'bonus', amount: '5000.00' }), line()] })).toBe(base);
    expect(hash({ version: 13 })).toBe(base);
    expect(hash({ rows: [line({ amount: '25000.01' })] })).not.toBe(base);
    expect(hash({ employee: { ...person, employee_id: 1545 } })).not.toBe(base);
    expect(hash({ month: '2026-12' })).not.toBe(base);
  });

  it('решение: нет снимка / stale / unchanged / конфликт / replaced', () => {
    const incoming = { version: 12, contentHash: 'h12' };
    expect(decideEmployeeMessage(null, incoming)).toBe('snapshot_required');
    expect(decideEmployeeMessage({ snapshotVersion: 10, employee: null }, incoming)).toBe('replaced');
    expect(decideEmployeeMessage({ snapshotVersion: 13, employee: null }, incoming)).toBe('stale');
    expect(decideEmployeeMessage({ snapshotVersion: 10, employee: { version: 14, contentHash: 'h14' } }, incoming)).toBe('stale');
    expect(decideEmployeeMessage({ snapshotVersion: 10, employee: { version: 12, contentHash: 'h12' } }, incoming)).toBe('unchanged');
    expect(decideEmployeeMessage({ snapshotVersion: 10, employee: { version: 12, contentHash: 'x' } }, incoming)).toBe('revision_conflict');
    // Номер занят снимком месяца.
    expect(decideEmployeeMessage({ snapshotVersion: 12, employee: null }, incoming)).toBe('revision_conflict');
    expect(decideEmployeeMessage({ snapshotVersion: 10, employee: { version: 11, contentHash: 'h11' } }, incoming)).toBe('replaced');
  });

  it('тот же сотрудник — по любому признаку', () => {
    const a = { employeeId: 1544, idFot: 1544, idAll: null };
    expect(sameDeductionPerson(a, { employeeId: 1544, idFot: null, idAll: ID_ALL })).toBe(true);
    expect(sameDeductionPerson({ employeeId: null, idFot: null, idAll: ID_ALL }, { employeeId: null, idFot: 9, idAll: ID_ALL.toUpperCase() })).toBe(true);
    expect(sameDeductionPerson({ employeeId: null, idFot: 77, idAll: null }, { employeeId: null, idFot: 77, idAll: null })).toBe(true);
    expect(sameDeductionPerson(a, { employeeId: 1600, idFot: 1600, idAll: null })).toBe(false);
    expect(sameDeductionPerson({ employeeId: null, idFot: null, idAll: null }, { employeeId: null, idFot: null, idAll: null })).toBe(false);
  });
});

describe('evaluateDeductionMonth — учёт строки', () => {
  const line = (over: Partial<IDeductionLineFacts> = {}): IDeductionLineFacts => ({
    lineId: 1, month: '2026-11', organizationInn: SU10, kind: 'loan_repayment', source: 'salary', amount: '30000.00', ...over,
  });
  const context = (over: Partial<IDeductionMonthContext> = {}): IDeductionMonthContext => ({
    orgCodes: ['su10'], gph: false, fotKinds: new Set(), snapshotMissing: false, similarUnmatched: false, ...over,
  });

  it('зарплата, премия, увольнение — в остатке, в копейках', () => {
    const result = evaluateDeductionMonth('2026-11', [
      line(), line({ lineId: 2, source: 'bonus', amount: '0.10' }), line({ lineId: 3, source: 'dismissal', amount: '0.20' }),
    ], context());
    expect(result.countedCents).toBe(3_000_030);
    expect(result.lines.every(item => item.counted)).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('сентябрь и октябрь — только показ: не вычитаются и ничего не блокируют', () => {
    const result = evaluateDeductionMonth('2026-09', [line({ month: '2026-09', source: 'other' })], context({
      snapshotMissing: true, similarUnmatched: true, fotKinds: new Set(['loan_repayment']),
    }));
    expect(result.lines[0]).toMatchObject({ counted: false, skip_reason: 'before_counted_from' });
    expect(result.countedCents).toBe(0);
    expect(result.sourceCents).toBe(3_000_000);
    expect(result.issues).toEqual([]);
  });

  it('отпуск и больничный — никогда: «Сумма» берёт уже уменьшенную ведомость', () => {
    const result = evaluateDeductionMonth('2026-11', [
      line({ source: 'vacation' }), line({ lineId: 2, source: 'sick_leave' }),
    ], context());
    expect(result.lines.map(item => item.skip_reason)).toEqual(['already_in_payout', 'already_in_payout']);
    expect(result.countedCents).toBe(0);
    expect(result.issues).toEqual([]);
  });

  it('«прочее» — не вычитается и блокирует остаток', () => {
    const result = evaluateDeductionMonth('2026-11', [line({ source: 'other' })], context());
    expect(result.lines[0]).toMatchObject({ counted: false, skip_reason: 'unknown_source' });
    expect(result.issues).toEqual(['unknown_source']);
  });

  it('другая организация сотрудника в месяце — не вычитается и блокирует (как ненайденная)', () => {
    const result = evaluateDeductionMonth('2026-11', [line({ organizationInn: SM })], context());
    expect(result.lines[0]).toMatchObject({ counted: false, skip_reason: 'organization_mismatch' });
    expect(result.issues).toEqual(['unmatched']);
    // Две организации в месяце — строка каждой учитывается.
    expect(evaluateDeductionMonth('2026-11', [line({ organizationInn: SM })], context({ orgCodes: ['su10', 'sm'] })).countedCents)
      .toBe(3_000_000);
  });

  it('месяц ГПХ — не вычитается', () => {
    const result = evaluateDeductionMonth('2026-11', [line()], context({ gph: true }));
    expect(result.lines[0]).toMatchObject({ counted: false, skip_reason: 'gph' });
  });

  it('дубль с удержанием ФОТ того же вида — учтено, но остаток не отдаётся', () => {
    const result = evaluateDeductionMonth('2026-11', [line(), line({ lineId: 2, kind: 'third_party' })], context({
      fotKinds: new Set(['loan_repayment', 'bank_fees']),
    }));
    expect(result.countedCents).toBe(6_000_000);
    expect(result.duplicates).toEqual(['loan_repayment']);
    expect(result.issues).toEqual(['duplicate']);
  });

  it('нет снимка подключённой организации и похожая ненайденная строка — препятствия без своих строк', () => {
    const result = evaluateDeductionMonth('2026-12', [], context({ snapshotMissing: true, similarUnmatched: true }));
    expect(result.issues).toEqual(['pending', 'unmatched']);
    expect(result.countedCents).toBe(0);
  });
});
