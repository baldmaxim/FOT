import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import type { IPayrollCalcClosed } from './payroll-calc.service.js';
import {
  approvalGate,
  blockGate,
  matchesUnmatchedLine,
  REMAINDER_REASONS,
  personNameKey,
  remainderContentHash,
  remainderExportState,
  remainderRow,
  type IRemainderHashInput,
  type IRemainderRowInput,
} from './payroll-remainder-1c.rules.js';

const closed = (over: Partial<IPayrollCalcClosed> = {}): IPayrollCalcClosed => ({
  state: 'closed',
  quality: 'materialized',
  basis_ids: [1],
  version_ids: [10],
  norm_days: 22,
  period_from: '2026-10-01',
  period_to: '2026-10-31',
  worked_days: { workday: 22, dayoff: 0 },
  absences: { vacation: 0, sick: 0, educational_leave: 0 } as IPayrollCalcClosed['absences'],
  rate_allowances: [],
  terms: [],
  lines: [{ code: 'contract', amount: '120000.00' }],
  deductions: [],
  accrued: '120000.00',
  deducted: '0.00',
  net: '120000.00',
  missing: [],
  ...over,
});

const input = (over: Partial<IRemainderRowInput> = {}): IRemainderRowInput => ({
  calc: closed(),
  net: '120000.00',
  issues: [],
  payouts: [],
  gph: false,
  organizations: 1,
  toPayPending: false,
  unmatchedPayout: false,
  payoutIdConflict: false,
  ...over,
});

const pay = (method: string, amount: string) => ({ method, amount });

describe('remainderRow — сумма (как calcRemainderAmount экрана)', () => {
  it('«Сумма» минус все ведомости месяца, в копейках', () => {
    const row = remainderRow(input({ payouts: [pay('Аванс', '50000.00'), pay('Зарплата за месяц', '35000.00')] }));
    expect(row).toEqual({ ready: true, reasons: [], remainder: '35000.00', net: '120000.00', paid: '85000.00', fss: '0.00', deductions_1c: '0.00',
    });
  });

  it('«ФСС в ЗП» (411) вычитается отдельно от ведомостей: paid прежний, проверки ведомостей его не видят', () => {
    const row = remainderRow(input({ payouts: [pay('Аванс', '50000.00')], fss: '2584.20' }));
    expect(row).toEqual({ ready: true, reasons: [], remainder: '67415.80', net: '120000.00', paid: '50000.00', fss: '2584.20', deductions_1c: '0.00',
    });
  });

  it('выплат нет — вся «Сумма»; ноль — 0.00', () => {
    expect(remainderRow(input()).remainder).toBe('120000.00');
    expect(remainderRow(input({ calc: closed({ net: '0.00' }), net: '0.00' })).remainder).toBe('0.00');
  });

  it('переплата — минус как есть', () => {
    expect(remainderRow(input({ payouts: [pay('Премии', '171000.00')] })).remainder).toBe('-51000.00');
  });

  it('копейки не плывут: 0,30 − 0,10 − 0,20 = 0,00', () => {
    const row = remainderRow(input({ net: '0.30', calc: closed({ net: '0.30' }), payouts: [pay('Аванс', '0.10'), pay('Премии', '0.20')] }));
    expect(row.remainder).toBe('0.00');
  });

  it('«Сумма» неизвестна — null и unknown_amount', () => {
    const row = remainderRow(input({ net: null, calc: closed({ net: null }) }));
    expect(row).toMatchObject({ ready: false, remainder: null, reasons: ['unknown_amount'] });
  });
});

describe('remainderRow — причины', () => {
  it('незакрытый месяц: табель, бригада без фиксации, не работал', () => {
    expect(remainderRow(input({ calc: { state: 'not_closed', reason: 'not_covered' }, net: null })).reasons)
      .toEqual(['timesheet_not_closed']);
    expect(remainderRow(input({ calc: { state: 'not_closed', reason: 'norm_conflict' }, net: null })).reasons)
      .toEqual(['timesheet_not_closed']);
    expect(remainderRow(input({ calc: { state: 'not_closed', reason: 'brigade_open' }, net: null })).reasons)
      .toEqual(['brigade_not_fixed']);
    expect(remainderRow(input({ calc: { state: 'not_closed', reason: 'no_period' }, net: null })).reasons)
      .toEqual(['not_worked']);
    expect(remainderRow(input({ calc: undefined, net: null })).reasons).toEqual(['not_worked']);
  });

  it('уволенный в месяце: незакрытый месяц — dismissed_in_month, а не «ждать закрытия табеля»', () => {
    const dismissed = { calc: { state: 'not_closed', reason: 'not_covered' } as const, net: null, dismissedInMonth: true };
    expect(remainderRow(input(dismissed)).reasons).toEqual(['dismissed_in_month']);
    expect(remainderRow(input({ ...dismissed, calc: { state: 'not_closed', reason: 'no_period' } })).reasons).toEqual(['not_worked']);
    // Закрытый расчёт уволенного — обычные правила (его «Увольнения» сверяет dismissal_payout_pending).
    expect(remainderRow(input({ dismissedInMonth: true })).ready).toBe(true);
  });

  it('неполнота как на экране, включая no_days (решение: не отдавать)', () => {
    const row = remainderRow(input({ issues: ['no_days'], calc: closed({ missing: ['no_days'] }) }));
    expect(row).toMatchObject({ ready: false, remainder: null, reasons: ['no_days'] });
    expect(remainderRow(input({ net: null, issues: ['brigade_output'] })).reasons).toEqual(['brigade_output']);
  });

  it('дни отпуска, больничного, учебного без суммы 1С — из исходного missing', () => {
    const row = remainderRow(input({ calc: closed({ missing: ['vacation_pay', 'sick_pay', 'educational_pay'] }) }));
    expect(row.reasons).toEqual(['vacation_pay', 'sick_pay', 'educational_pay']);
    expect(row.remainder).toBeNull();
  });

  it('отпускные в «Сумме» = ведомости «Отпуска» — готово; «Оплачено» без ведомости или другая сумма — нет', () => {
    const calc = closed({ lines: [{ code: 'contract', amount: '60000.00' }, { code: 'vacation', amount: '30000.00' }], net: '90000.00' });
    expect(remainderRow(input({ calc, net: '90000.00', payouts: [pay('Отпуска', '30000.00'), pay('Аванс', '30000.00')] })))
      .toMatchObject({ ready: true, remainder: '30000.00' });
    expect(remainderRow(input({ calc, net: '90000.00', payouts: [pay('Аванс', '30000.00')] })).reasons)
      .toEqual(['absence_payout_mismatch']);
    expect(remainderRow(input({ calc, net: '90000.00', payouts: [pay('Отпуска', '26100.00')] })).reasons)
      .toEqual(['absence_payout_mismatch']);
  });

  it('больничные — тот же контроль по «Больничные листы»', () => {
    const calc = closed({ lines: [{ code: 'contract', amount: '60000.00' }, { code: 'sick_leave', amount: '5000.00' }], net: '65000.00' });
    expect(remainderRow(input({ calc, net: '65000.00', payouts: [pay('Больничные листы', '5000.00')] })).ready).toBe(true);
    expect(remainderRow(input({ calc, net: '65000.00' })).reasons).toEqual(['absence_payout_mismatch']);
  });

  it('больничный при «РБ» (доля РБ снята) — сверка до снятия: готово, остаток вычитает ведомость целиком', () => {
    // Андрусевич, ноябрь 2026: ведомость 5 216,02, РБ 2 из 4 дн. — в «Сумме» 2 608,01.
    const calc = closed({
      lines: [
        { code: 'contract', amount: '140000.00' },
        {
          code: 'sick_leave',
          amount: '2608.01',
          parts: [
            { kind: 'payout_1c', doc_number: '0000-003320', doc_date: '2026-12-01', amount: '5216.02' },
            { kind: 'sick_worked', days: 2, sick_days: 2, amount: '-2608.01' },
          ],
        },
      ],
      net: '142608.01',
    });
    const payouts = [pay('Больничные листы', '5216.02'), pay('Аванс', '37800.40')];
    expect(remainderRow(input({ calc, net: '142608.01', payouts }))).toMatchObject({ ready: true, remainder: '99591.59' });
    // Ведомости нет или другая сумма — как раньше, mismatch.
    expect(remainderRow(input({ calc, net: '142608.01', payouts: [pay('Аванс', '37800.40')] })).reasons)
      .toEqual(['absence_payout_mismatch']);
    expect(remainderRow(input({ calc, net: '142608.01', payouts: [pay('Больничные листы', '2608.01')] })).reasons)
      .toEqual(['absence_payout_mismatch']);
    // Только РБ: строка 0,00, ведомость целиком гасится окладом.
    const zero = closed({
      lines: [
        { code: 'contract', amount: '60000.00' },
        {
          code: 'sick_leave',
          amount: '0.00',
          parts: [
            { kind: 'payout_1c', doc_number: '0000-003300', doc_date: '2026-11-30', amount: '3453.84' },
            { kind: 'sick_worked', days: 8, sick_days: 0, amount: '-3453.84' },
          ],
        },
      ],
      net: '60000.00',
    });
    expect(remainderRow(input({ calc: zero, net: '60000.00', payouts: [pay('Больничные листы', '3453.84')] })))
      .toMatchObject({ ready: true, remainder: '56546.16' });
  });

  it('больничный из «Оплачено» — контроль прежний: с той же ведомостью готово, без неё mismatch', () => {
    const calc = closed({
      lines: [
        { code: 'contract', amount: '60000.00' },
        { code: 'sick_leave', amount: '2357.30', parts: [{ kind: 'paid_1c', amount: '2357.30' }] },
      ],
      net: '62357.30',
    });
    expect(remainderRow(input({ calc, net: '62357.30', payouts: [pay('Больничные листы', '2357.30')] })).ready).toBe(true);
    expect(remainderRow(input({ calc, net: '62357.30' })).reasons).toEqual(['absence_payout_mismatch']);
  });

  it('компенсация и пособие увольнения без ведомости «Увольнения» — не готово', () => {
    const calc = closed({
      lines: [{ code: 'contract', amount: '40000.00' }, { code: 'vacation_compensation', amount: '20000.00' }],
      net: '60000.00',
    });
    expect(remainderRow(input({ calc, net: '60000.00', payouts: [pay('Аванс', '20000.00')] })).reasons)
      .toEqual(['dismissal_payout_pending']);
    expect(remainderRow(input({ calc, net: '60000.00', payouts: [pay('Аванс', '20000.00'), pay('Увольнения', '40000.00')] })))
      .toMatchObject({ ready: true, remainder: '0.00' });
  });

  it('«ЗП к выплате», похожая ведомость без сотрудника, другой код физлица, организации, ГПХ', () => {
    expect(remainderRow(input({ toPayPending: true })).reasons).toEqual(['to_pay_pending']);
    expect(remainderRow(input({ unmatchedPayout: true })).reasons).toEqual(['unmatched_payout']);
    expect(remainderRow(input({ payoutIdConflict: true })).reasons).toEqual(['payout_id_conflict']);
    expect(remainderRow(input({ organizations: 2 })).reasons).toEqual(['organization_changed']);
    expect(remainderRow(input({ organizations: 0 })).reasons).toEqual(['organization_unknown']);
    expect(remainderRow(input({ gph: true })).reasons).toEqual(['gph']);
  });

  it('организация не подключена к оплате по API (СМ) — не готово; подключена или не указано — как обычно', () => {
    expect(remainderRow(input({ organizationConnected: false }))).toMatchObject({
      ready: false, remainder: null, reasons: ['organization_not_connected'],
    });
    expect(remainderRow(input({ organizationConnected: true })).ready).toBe(true);
    expect(remainderRow(input()).ready).toBe(true);
  });

  it('несколько причин — в порядке списка, суммы нет', () => {
    const row = remainderRow(input({ gph: true, toPayPending: true, calc: { state: 'not_closed', reason: 'brigade_open' }, net: null }));
    expect(row).toMatchObject({ ready: false, remainder: null, reasons: ['brigade_not_fixed', 'to_pay_pending', 'gph'] });
  });
});

describe('approvalGate — отметка «К выплате»', () => {
  const ready = remainderRow(input({ payouts: [pay('Аванс', '50000.00')] }));

  it('отметка с теми же «Суммой» и выплатами — остаток как есть', () => {
    expect(approvalGate(ready, { net: '120000.00', paid: '50000.00', fss: '0.00' })).toEqual(ready);
    expect(approvalGate(ready, { net: '120000', paid: '50000.0', fss: '0.00' }).remainder).toBe('70000.00');
  });

  it('«ФСС в ЗП» изменилось после отметки — not_approved; вернулось то же — отметка снова действует', () => {
    const withFss = remainderRow(input({ payouts: [pay('Аванс', '50000.00')], fss: '2584.20' }));
    expect(approvalGate(withFss, { net: '120000.00', paid: '50000.00', fss: '0.00' })).toMatchObject({ ready: false, reasons: ['not_approved'] });
    expect(approvalGate(withFss, { net: '120000.00', paid: '50000.00', fss: '2584.20' })).toMatchObject({ ready: true, remainder: '67415.80' });
    expect(approvalGate(ready, { net: '120000.00', paid: '50000.00', fss: '2584.20' })).toMatchObject({ reasons: ['not_approved'] });
  });

  it('нет отметки, изменилась «Сумма» или выплаты — not_approved, суммы нет', () => {
    const blocked = {
      ready: false, reasons: ['not_approved'], remainder: null, net: '120000.00', paid: '50000.00', fss: '0.00', deductions_1c: '0.00',
    };
    expect(approvalGate(ready, null)).toEqual(blocked);
    expect(approvalGate(ready, { net: '119999.99', paid: '50000.00', fss: '0.00' })).toEqual(blocked);
    expect(approvalGate(ready, { net: '120000.00', paid: '40000.00', fss: '0.00' })).toEqual(blocked);
  });

  it('0,00 и минус — без отметки: платить нечего, 0,00 после «Премий» — проверка 1С', () => {
    const paidOff = remainderRow(input({ payouts: [pay('Аванс', '50000.00'), pay('Премии', '70000.00')] }));
    expect(approvalGate(paidOff, null)).toMatchObject({ ready: true, remainder: '0.00' });
    // Отправили, 1С заплатила: выплаты другие, но остаток 0,00 — отдаётся.
    expect(approvalGate(paidOff, { net: '120000.00', paid: '50000.00', fss: '0.00' })).toMatchObject({ ready: true, remainder: '0.00' });
    const overpaid = remainderRow(input({ payouts: [pay('Премии', '171000.00')] }));
    expect(approvalGate(overpaid, null)).toMatchObject({ ready: true, remainder: '-51000.00' });
  });

  it('не готовая строка — прежние причины, отметка не нужна', () => {
    const notReady = remainderRow(input({ gph: true }));
    expect(approvalGate(notReady, null)).toEqual(notReady);
  });
});

describe('похожая ведомость без сотрудника', () => {
  const person = { employee_id: 6112, id_all: null, full_name: 'Асанов Илгор Абужабборович', last_name: 'Асанов', first_name: 'Илгор' };

  it('фамилия и имя без регистра и ё — отчество не важно', () => {
    expect(personNameKey('Асанов Илгор Абдужабборович')).toBe('асанов илгор');
    expect(personNameKey('Пётр')).toBeNull();
    expect(matchesUnmatchedLine(person, { full_name_1c: 'АСАНОВ  Илгор Абдужабборович', person_id_all: null, id_fot_1c: null })).toBe(true);
    expect(matchesUnmatchedLine(person, { full_name_1c: 'Асанов Ильгиз', person_id_all: null, id_fot_1c: null })).toBe(false);
  });

  it('тот же ID_FOT или код физлица', () => {
    expect(matchesUnmatchedLine(person, { full_name_1c: 'Иванов Иван', person_id_all: null, id_fot_1c: 6112 })).toBe(true);
    const withCode = { ...person, id_all: 'AAAAAAAA-0000-0000-0000-000000000001' };
    expect(matchesUnmatchedLine(withCode, { full_name_1c: 'Иванов Иван', person_id_all: 'aaaaaaaa-0000-0000-0000-000000000001', id_fot_1c: null }))
      .toBe(true);
  });

  it('без фамилии и имени в карточке — по ФИО', () => {
    const noParts = { ...person, last_name: null, first_name: null, full_name: 'Ёлкин Пётр Ильич (1)' };
    expect(matchesUnmatchedLine(noParts, { full_name_1c: 'Елкин Петр', person_id_all: null, id_fot_1c: null })).toBe(true);
  });
});

describe('remainderContentHash — хеш строки для 1С', () => {
  const base: IRemainderHashInput = {
    employeeId: 7, month: '2026-10', ready: true, reasons: [], remainder: '70000.00', net: '120000.00', paid: '50000.00',
  };

  it('копейки строкой в любом виде — один хеш; любая сумма или причина — другой', () => {
    const hash = remainderContentHash(base);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(remainderContentHash({ ...base, remainder: '70000', net: '120000.0', paid: '50000.000' })).toBe(hash);
    expect(remainderContentHash({ ...base, net: '119000.00', remainder: '69000.00' })).not.toBe(hash);
    expect(remainderContentHash({ ...base, paid: '50000.01', remainder: '69999.99' })).not.toBe(hash);
    expect(remainderContentHash({ ...base, ready: false, reasons: ['not_approved'], remainder: null })).not.toBe(hash);
    expect(remainderContentHash({ ...base, employeeId: 8 })).not.toBe(hash);
    expect(remainderContentHash({ ...base, month: '2026-11' })).not.toBe(hash);
  });

  it('«ФСС в ЗП» 0 — хеш прежний (строки, взятые до реестров ФСС, не «changed»); не 0 — другой', () => {
    const hash = remainderContentHash(base);
    // Прежняя формула хеша (до 411) — без ФСС.
    const legacy = createHash('sha256').update(JSON.stringify([7, '2026-10', true, [], 7000000, 12000000, 5000000])).digest('hex');
    expect(hash).toBe(legacy);
    expect(remainderContentHash({ ...base, fss: '0.00' })).toBe(hash);
    expect(remainderContentHash({ ...base, fss: '2584.20', remainder: '67415.80' }))
      .not.toBe(remainderContentHash({ ...base, remainder: '67415.80' }));
  });

  it('удержания 1С (413): 0 — хеш прежний (и со «ФСС в ЗП»); не 0 — своей меткой, не путаются с ФСС той же суммы', () => {
    const hash = remainderContentHash(base);
    expect(remainderContentHash({ ...base, deductions1c: '0.00' })).toBe(hash);
    const withFss = { ...base, fss: '2584.20', remainder: '67415.80' };
    expect(remainderContentHash({ ...withFss, deductions1c: '0.00' })).toBe(remainderContentHash(withFss));
    const asDeduction = remainderContentHash({ ...base, deductions1c: '2584.20', remainder: '67415.80' });
    expect(asDeduction).not.toBe(remainderContentHash(withFss));
    expect(asDeduction).not.toBe(remainderContentHash({ ...base, remainder: '67415.80' }));
  });
});

describe('удержания 1С (413) в остатке', () => {
  it('вычитаются отдельно от ведомостей и ФСС: paid и проверки ведомостей прежние', () => {
    const row = remainderRow(input({ payouts: [pay('Аванс', '50000.00')], fss: '2584.20', deductions1c: '30000.00' }));
    expect(row).toEqual({
      ready: true, reasons: [], remainder: '37415.80', net: '120000.00', paid: '50000.00', fss: '2584.20', deductions_1c: '30000.00',
    });
  });

  it('сторно (минус) возвращает в остаток', () => {
    expect(remainderRow(input({ deductions1c: '-100.10' })).remainder).toBe('120100.10');
  });

  it('препятствия — причины строки, остатка нет', () => {
    const row = remainderRow(input({ deductions1c: '30000.00', deductionIssues: ['pending', 'unmatched', 'unknown_source', 'duplicate'] }));
    expect(row).toMatchObject({
      ready: false, remainder: null,
      reasons: ['deductions_pending', 'unmatched_deduction', 'deduction_unknown_source', 'deduction_duplicate'],
    });
  });

  it('ворота «К выплате»: отметка без удержания не пропускает остаток с удержанием; с той же суммой — пропускает', () => {
    const withDeduction = remainderRow(input({ payouts: [pay('Аванс', '50000.00')], deductions1c: '10875.00' }));
    const before = { net: '120000.00', paid: '50000.00', fss: '0.00' };
    expect(approvalGate(withDeduction, before)).toMatchObject({ ready: false, reasons: ['not_approved'] });
    expect(approvalGate(withDeduction, { ...before, deductions_1c: '0.00' })).toMatchObject({ reasons: ['not_approved'] });
    expect(approvalGate(withDeduction, { ...before, deductions_1c: '10875.00' })).toMatchObject({ ready: true, remainder: '59125.00' });
  });
});

describe('remainderExportState — состояние строки для 1С', () => {
  const H = 'a'.repeat(64);
  const OTHER = 'b'.repeat(64);
  const ready = { ready: true, remainder: '70000.00' };
  const zero = { ready: true, remainder: '0.00' };
  const minus = { ready: true, remainder: '-5000.00' };
  const gated = { ready: false, remainder: null };

  it('без подтверждения: к выплате — ready, иначе not_ready', () => {
    expect(remainderExportState(ready, H, null, false)).toBe('ready');
    expect(remainderExportState(zero, H, null, false)).toBe('not_ready');
    expect(remainderExportState(minus, H, null, false)).toBe('not_ready');
    expect(remainderExportState(gated, H, null, false)).toBe('not_ready');
  });

  it('подтверждено, ведомость не пришла: тот же хеш — exported, иначе changed', () => {
    expect(remainderExportState(ready, H, { contentHash: H }, false)).toBe('exported');
    expect(remainderExportState(ready, OTHER, { contentHash: H }, false)).toBe('changed');
    expect(remainderExportState(gated, OTHER, { contentHash: H }, false)).toBe('changed');
  });

  it('ведомость пришла: 0,00 — paid; доплата к выплате — ready; минус или не к выплате — changed', () => {
    expect(remainderExportState(zero, OTHER, { contentHash: H }, true)).toBe('paid');
    expect(remainderExportState(ready, OTHER, { contentHash: H }, true)).toBe('ready');
    expect(remainderExportState(minus, OTHER, { contentHash: H }, true)).toBe('changed');
    expect(remainderExportState(gated, OTHER, { contentHash: H }, true)).toBe('changed');
    expect(remainderExportState({ ready: false, remainder: '0.00' }, OTHER, { contentHash: H }, true)).toBe('changed');
  });
});

describe('«Вернуть» документ (419) и отметка «К выплате» — по суммам, без своей логики', () => {
  const H = (row: ReturnType<typeof remainderRow>) => remainderContentHash({
    employeeId: 7, month: '2026-12', ready: row.ready, reasons: row.reasons, remainder: row.remainder, net: row.net,
    paid: row.paid, fss: row.fss, deductions1c: row.deductions_1c,
  });
  // С доплатой 10 000: «Сумма» 120 000, аванс 50 000 — остаток 70 000; без неё (удалена) — 110 000.
  const withDoc = remainderRow(input({ net: '120000.00', payouts: [pay('Аванс', '50000.00')] }));
  const withoutDoc = remainderRow(input({ net: '110000.00', payouts: [pay('Аванс', '50000.00')] }));
  const sentWithDoc = { net: '120000.00', paid: '50000.00', fss: '0.00' };

  it('вернули — те же четыре суммы, что в отметке: отметка снова действует; без документа — not_approved', () => {
    expect(approvalGate(withoutDoc, sentWithDoc)).toMatchObject({ ready: false, reasons: ['not_approved'] });
    expect(approvalGate(withDoc, sentWithDoc)).toMatchObject({ ready: true, remainder: '70000.00' });
  });

  it('тот же «Остаток» при другой «Сумме» и выплатах — not_approved: отправить заново', () => {
    // Отправили без документа при авансе 40 000 (остаток 70 000), вернули документ и пришёл аванс 10 000 — снова 70 000.
    const sentWithoutDoc = { net: '110000.00', paid: '40000.00', fss: '0.00' };
    const restored = remainderRow(input({ net: '120000.00', payouts: [pay('Аванс', '40000.00'), pay('Аванс', '10000.00')] }));
    expect(restored.remainder).toBe('70000.00');
    expect(approvalGate(restored, sentWithoutDoc)).toMatchObject({ ready: false, reasons: ['not_approved'], remainder: null });
  });

  it('1С подтвердила A с документом → удалили (changed) → вернули: тот же хеш — exported, проводит ровно A', () => {
    const a = approvalGate(withDoc, sentWithDoc);
    const ack = { contentHash: H(a) };
    expect(remainderExportState(approvalGate(withoutDoc, sentWithDoc), H(approvalGate(withoutDoc, sentWithDoc)), ack, false))
      .toBe('changed');
    const back = approvalGate(withDoc, sentWithDoc);
    expect(remainderExportState(back, H(back), ack, false)).toBe('exported');
  });

  it('удалили, отправили заново A′, 1С взяла A′, затем вернули — не совпадает с отметкой A′: not_approved и changed', () => {
    const sentWithoutDoc = { net: '110000.00', paid: '50000.00', fss: '0.00' };
    const aPrime = approvalGate(withoutDoc, sentWithoutDoc);
    expect(aPrime).toMatchObject({ ready: true, remainder: '60000.00' });
    const back = approvalGate(withDoc, sentWithoutDoc);
    expect(back).toMatchObject({ ready: false, reasons: ['not_approved'] });
    expect(remainderExportState(back, H(back), { contentHash: H(aPrime) }, false)).toBe('changed');
  });

  it('после учтённой ведомости «Премии» вернули документ — остаток не 0,00: доплата к выплате или changed', () => {
    const paidOff = remainderRow(input({ net: '110000.00', payouts: [pay('Аванс', '50000.00'), pay('Премии', '60000.00')] }));
    const ack = { contentHash: H(paidOff) };
    expect(remainderExportState(paidOff, H(paidOff), ack, true)).toBe('paid');
    const back = approvalGate(
      remainderRow(input({ net: '120000.00', payouts: [pay('Аванс', '50000.00'), pay('Премии', '60000.00')] })),
      { net: '110000.00', paid: '50000.00', fss: '0.00' },
    );
    expect(back).toMatchObject({ ready: false, reasons: ['not_approved'] });
    expect(remainderExportState(back, H(back), ack, true)).toBe('changed');
  });
});

describe('blockGate — «Блокировка премии» (420)', () => {
  const ready = remainderRow(input({ payouts: [pay('Аванс', '50000.00')] }));
  const sent = { net: '120000.00', paid: '50000.00', fss: '0.00' };
  // Порядок сервиса для 1С: settlementGate → blockGate → approvalGate.
  const forOneC = (row: ReturnType<typeof remainderRow>, blocked: boolean, approval: typeof sent | null) => (
    approvalGate(blockGate(row, blocked), approval)
  );

  it('готовый положительный остаток — payment_blocked без суммы, и с отметкой «К выплате»; «Сумма» и выплаты те же', () => {
    const shut = {
      ready: false, reasons: ['payment_blocked'], remainder: null, net: '120000.00', paid: '50000.00', fss: '0.00', deductions_1c: '0.00',
    };
    expect(forOneC(ready, true, sent)).toEqual(shut);
    // Без отметки — тоже payment_blocked, а не not_approved: блок перебивает.
    expect(forOneC(ready, true, null)).toEqual(shut);
    expect(REMAINDER_REASONS.indexOf('payment_blocked')).toBe(REMAINDER_REASONS.indexOf('not_approved') - 1);
  });

  it('без блока — как было: отметка действует, без неё not_approved', () => {
    expect(forOneC(ready, false, sent)).toEqual(approvalGate(ready, sent));
    expect(forOneC(ready, false, null)).toMatchObject({ reasons: ['not_approved'] });
    expect(blockGate(ready, false)).toBe(ready);
  });

  it('0,00, минус и не готовые — как есть: платить нечего', () => {
    const paidOff = remainderRow(input({ payouts: [pay('Аванс', '50000.00'), pay('Премии', '70000.00')] }));
    expect(forOneC(paidOff, true, null)).toMatchObject({ ready: true, remainder: '0.00', reasons: [] });
    const overpaid = remainderRow(input({ payouts: [pay('Премии', '171000.00')] }));
    expect(forOneC(overpaid, true, null)).toMatchObject({ ready: true, remainder: '-51000.00' });
    const notReady = remainderRow(input({ gph: true }));
    expect(blockGate(notReady, true)).toBe(notReady);
  });

  it('хеш заблокированной другой: 1С видит, что строка не та, что взята', () => {
    const hash = (row: ReturnType<typeof remainderRow>) => remainderContentHash({
      employeeId: 7, month: '2026-12', ready: row.ready, reasons: row.reasons, remainder: row.remainder, net: row.net, paid: row.paid,
      fss: row.fss, deductions1c: row.deductions_1c,
    });
    const open = approvalGate(ready, sent);
    const shut = forOneC(ready, true, sent);
    expect(hash(shut)).not.toBe(hash(open));
    expect(remainderExportState(shut, hash(shut), { contentHash: hash(open) }, false)).toBe('changed');
    // Блок после учтённой ведомости и доплаты: остаток к выплате снова есть — заблокирован, состояние changed.
    const topUp = remainderRow(input({ payouts: [pay('Аванс', '50000.00'), pay('Премии', '60000.00')] }));
    const topUpShut = forOneC(topUp, true, { net: '120000.00', paid: '110000.00', fss: '0.00' });
    expect(topUpShut).toMatchObject({ ready: false, reasons: ['payment_blocked'], remainder: null });
    expect(remainderExportState(topUpShut, hash(topUpShut), { contentHash: hash(open) }, true)).toBe('changed');
  });
});
