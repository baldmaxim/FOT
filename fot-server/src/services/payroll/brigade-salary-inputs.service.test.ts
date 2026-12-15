import crypto from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  brigadeOutputMode,
  brigadeSalaryInputsHash,
  brigadeSalaryLockKey,
  totalBrigadeOutput,
  type IBrigadeSalaryInputs,
} from './brigade-salary-inputs.service.js';
import { ktuToHundredths } from './brigade-salary.calc.js';

const inputs = (over: Partial<IBrigadeSalaryInputs> = {}): IBrigadeSalaryInputs => ({
  outputs: new Map([['wave', { amount: '100000.5', object_name: 'ЖК Wave' }]]),
  brigadeOutput: null,
  // КТУ в сотых (414): 1,5 и 1,0; в отпечатке — прежние десятые (legacyHash с [1951, 15]).
  ktu: new Map([[1951, 150], [2325, 100]]),
  ...over,
});

/** Отпечаток до 341 — та же формула без ключа brigade. */
const legacyHash = (outputs: Array<[string, string]>, ktu: Array<[number, number]>): string => (
  `v2:${crypto.createHash('sha256').update(JSON.stringify({ outputs, ktu })).digest('hex')}`
);

describe('отпечаток ввода бригады и сумма бригаде (341)', () => {
  it('без суммы бригаде — байт-в-байт прежний: закрытые месяцы не пересчитываются', () => {
    // КТУ 1,0 не входит, сумма — нормализована до копеек.
    expect(brigadeSalaryInputsHash(inputs())).toBe(legacyHash([['wave', '100000.50']], [[1951, 15]]));
    expect(brigadeSalaryInputsHash(inputs({ outputs: new Map() }))).toBe(legacyHash([], [[1951, 15]]));
  });

  it('сумма бригаде меняет отпечаток; запись суммы разными строками — один отпечаток; стёрли — прежний', () => {
    const base = inputs({ outputs: new Map() });
    const withBrigade = inputs({ outputs: new Map(), brigadeOutput: '1000000' });
    expect(brigadeSalaryInputsHash(withBrigade)).not.toBe(brigadeSalaryInputsHash(base));
    expect(brigadeSalaryInputsHash(withBrigade)).toBe(brigadeSalaryInputsHash({ ...withBrigade, brigadeOutput: '1000000.00' }));
    expect(brigadeSalaryInputsHash({ ...withBrigade, brigadeOutput: null })).toBe(brigadeSalaryInputsHash(base));
  });

  it('режим и выработка, по которой делятся доли', () => {
    expect(brigadeOutputMode(inputs())).toBe('objects');
    expect(totalBrigadeOutput(inputs())).toBe('100000.50');
    expect(totalBrigadeOutput(inputs({ outputs: new Map() }))).toBeNull();
    const brigade = inputs({ outputs: new Map(), brigadeOutput: '250000' });
    expect(brigadeOutputMode(brigade)).toBe('brigade');
    expect(totalBrigadeOutput(brigade)).toBe('250000.00');
    expect(totalBrigadeOutput({ ...brigade, brigadeOutput: '0.00' })).toBe('0.00');
  });

  it('ключ замка — как у фиксации расчёта и триггера 341', () => {
    expect(brigadeSalaryLockKey('5049c2c9-1334-49e6-8d55-7a04bebcaa8c', '2026-10'))
      .toBe('brigade_salary:5049c2c9-1334-49e6-8d55-7a04bebcaa8c:2026-10');
  });
});

describe('отпечаток ввода и вписанные доли (355)', () => {
  /** Отпечаток до 355 с суммой бригаде — формула 341. */
  const legacyBrigadeHash = (ktu: Array<[number, number]>, brigade: string): string => (
    `v2:${crypto.createHash('sha256').update(JSON.stringify({ outputs: [], ktu, brigade })).digest('hex')}`
  );

  it('без вписанных долей — байт-в-байт прежний в обоих режимах и с КТУ ≠ 1,0', () => {
    expect(brigadeSalaryInputsHash(inputs())).toBe(legacyHash([['wave', '100000.50']], [[1951, 15]]));
    expect(brigadeSalaryInputsHash(inputs({ outputs: new Map(), brigadeOutput: '250000' })))
      .toBe(legacyBrigadeHash([[1951, 15]], '250000.00'));
    // Пустая карта долей — как её отсутствие.
    expect(brigadeSalaryInputsHash(inputs({ fixedShares: new Map() }))).toBe(brigadeSalaryInputsHash(inputs()));
    expect(brigadeSalaryInputsHash(inputs({ fixedShares: new Map([['wave', new Map()]]) })))
      .toBe(brigadeSalaryInputsHash(inputs()));
  });

  it('вписанная доля меняет отпечаток; порядок и запись суммы не важны; 0,00 — тоже доля', () => {
    const one = inputs({ fixedShares: new Map([['wave', new Map([[1951, '150000'], [2325, '0.00']])]]) });
    const same = inputs({ fixedShares: new Map([['wave', new Map([[2325, '0'], [1951, '150000.00']])]]) });
    expect(brigadeSalaryInputsHash(one)).not.toBe(brigadeSalaryInputsHash(inputs()));
    expect(brigadeSalaryInputsHash(one)).toBe(brigadeSalaryInputsHash(same));
    const withoutZero = inputs({ fixedShares: new Map([['wave', new Map([[1951, '150000']])]]) });
    expect(brigadeSalaryInputsHash(one)).not.toBe(brigadeSalaryInputsHash(withoutZero));
  });
});

describe('отпечаток ввода и окладники (27.11.2026)', () => {
  it('без окладников (нет поля или пусто) — отпечаток прежний, байт-в-байт', () => {
    expect(brigadeSalaryInputsHash(inputs({ salariedDates: new Map() }))).toBe(legacyHash([['wave', '100000.50']], [[1951, 15]]));
    expect(brigadeSalaryInputsHash(inputs({ salariedDates: new Map([[7, []]]) })))
      .toBe(legacyHash([['wave', '100000.50']], [[1951, 15]]));
  });

  it('дали, сдвинули или закрыли оклад — отпечаток меняется; порядок не важен', () => {
    const base = brigadeSalaryInputsHash(inputs());
    const salaried = inputs({ salariedDates: new Map([[7, ['2026-11-02', '2026-11-01']], [5, ['2026-11-01']]]) });
    const sameReordered = inputs({ salariedDates: new Map([[5, ['2026-11-01']], [7, ['2026-11-01', '2026-11-02']]]) });
    const shifted = inputs({ salariedDates: new Map([[5, ['2026-11-01']], [7, ['2026-11-02']]]) });

    expect(brigadeSalaryInputsHash(salaried)).not.toBe(base);
    expect(brigadeSalaryInputsHash(salaried)).toBe(brigadeSalaryInputsHash(sameReordered));
    expect(brigadeSalaryInputsHash(shifted)).not.toBe(brigadeSalaryInputsHash(salaried));
  });
});

describe('отпечаток ввода и КТУ с сотыми (414)', () => {
  // Литералы сняты кодом до 414 (КТУ в десятых): отпечатки закрытых месяцев без сотых обязаны совпасть байт-в-байт.
  it('golden: КТУ, вписанные доли, окладники и сумма бригаде — отпечаток как до 414', () => {
    const full: IBrigadeSalaryInputs = {
      outputs: new Map([
        ['wave', { amount: '100000.5', object_name: 'ЖК Wave' }],
        ['alia', { amount: '250000', object_name: 'ЖК Alia' }],
      ]),
      brigadeOutput: null,
      ktu: new Map([[1951, 150], [2325, 100], [77, 80], [3001, 220], [12, 0]]),
      fixedShares: new Map([['wave', new Map([[1951, '30000'], [77, '0']])]]),
      salariedDates: new Map([[2325, ['2026-11-03', '2026-11-02']]]),
    };
    expect(brigadeSalaryInputsHash(full)).toBe('v2:97da3c8bf5159ff4cfd0cd953b01e9ab1e0ecd7ec939723b819dcf8816ca7865');
    const brigade: IBrigadeSalaryInputs = {
      outputs: new Map(),
      brigadeOutput: '250000',
      ktu: new Map([[1951, 150], [12, 0]]),
      fixedShares: new Map([['__brigade__', new Map([[12, '1000.5']])]]),
    };
    expect(brigadeSalaryInputsHash(brigade)).toBe('v2:e766657c6204900ebbd292df9d2863980b2d3cb0863132b5207045a19d7dbdd9');
  });

  it('сотые меняют отпечаток: 1,56 ≠ 1,5 ≠ 1,6; одно значение — один отпечаток', () => {
    const of = (hundredths: number): string => brigadeSalaryInputsHash(inputs({ ktu: new Map([[1951, hundredths]]) }));
    expect(of(156)).not.toBe(of(150));
    expect(of(156)).not.toBe(of(160));
    expect(of(156)).not.toBe(of(15));
    expect(of(156)).toBe(of(156));
    expect(of(150)).toBe(legacyHash([['wave', '100000.50']], [[1951, 15]]));
  });

  it('все КТУ 0,0…2,2 с шагом 0,1 — отпечаток до 414: из numeric(2,1) (\'1.5\') и numeric(3,2) (\'1.50\') одинаково', () => {
    for (let tenths = 0; tenths <= 22; tenths += 1) {
      for (const text of [(tenths / 10).toFixed(1), (tenths / 10).toFixed(2)]) {
        // Как читал старый код: Math.round(Number(ktu) * 10).
        expect(Math.round(Number(text) * 10)).toBe(tenths);
        const hash = brigadeSalaryInputsHash(inputs({ ktu: new Map([[1951, ktuToHundredths(text)]]) }));
        expect(hash).toBe(legacyHash([['wave', '100000.50']], tenths === 10 ? [] : [[1951, tenths]]));
      }
    }
  });
});
