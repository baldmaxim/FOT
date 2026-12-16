import { beforeEach, describe, expect, it, vi } from 'vitest';

const { pgQuery } = vi.hoisted(() => ({ pgQuery: vi.fn() }));

vi.mock('../config/postgres.js', () => ({ query: pgQuery }));
// «Шифр» теста: enc:<значение> → значение, broken — ошибка расшифровки (decryptFieldSafe отдаёт null).
vi.mock('./hr-crypto.service.js', () => ({
  decryptFieldSafe: (enc: string | null) => (enc && enc.startsWith('enc:') ? enc.slice(4) : null),
}));

import { attachEmployeeInn } from './public-timesheet-inn.js';

const VALID_INN = '500100732259';
const VALID_INN_2 = '770012345606';

interface ITestPayload extends Record<string, unknown> {
  approval: { id: number };
  employees: Array<{ identity: Record<string, unknown>; days: Record<string, unknown> }>;
}

const payload = (): ITestPayload => ({
  approval: { id: 855 },
  employees: [
    { identity: { employee_id: 501, tab_number: '01476', full_name: 'Иванов Иван Иванович' }, days: {} },
    { identity: { employee_id: 502, tab_number: null, full_name: 'Петров Пётр Петрович' }, days: {} },
    { identity: { employee_id: 503, tab_number: null, full_name: 'Сидоров Сидор Сидорович' }, days: {} },
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
  pgQuery.mockResolvedValue([]);
});

describe('attachEmployeeInn', () => {
  it('ИНН из карточки — в identity.inn, остальные поля identity и тела не меняются', async () => {
    pgQuery.mockResolvedValue([
      { employee_id: 501, inn_enc: `enc:${VALID_INN}` },
      { employee_id: 503, inn_enc: `enc:${VALID_INN_2}` },
    ]);

    const result = await attachEmployeeInn(payload());

    expect(result.approval).toEqual({ id: 855 });
    expect(result.employees.map(e => e.identity)).toEqual([
      { employee_id: 501, tab_number: '01476', full_name: 'Иванов Иван Иванович', inn: VALID_INN },
      { employee_id: 502, tab_number: null, full_name: 'Петров Пётр Петрович', inn: null },
      { employee_id: 503, tab_number: null, full_name: 'Сидоров Сидор Сидорович', inn: VALID_INN_2 },
    ]);
    expect(pgQuery).toHaveBeenCalledTimes(1);
    expect(pgQuery.mock.calls[0]![1]).toEqual([[501, 502, 503]]);
  });

  it('не расшифровался, неверная контрольная сумма или не 12 цифр — null', async () => {
    pgQuery.mockResolvedValue([
      { employee_id: 501, inn_enc: 'broken' },
      { employee_id: 502, inn_enc: 'enc:500100732250' },
      { employee_id: 503, inn_enc: 'enc:7736255508' },
    ]);

    const result = await attachEmployeeInn(payload());

    expect(result.employees.map(e => e.identity.inn)).toEqual([null, null, null]);
  });

  it('пробелы и дефисы в сохранённом ИНН не мешают — отдаются 12 цифр', async () => {
    pgQuery.mockResolvedValue([{ employee_id: 501, inn_enc: 'enc:5001-0073 2259' }]);

    const result = await attachEmployeeInn(payload());

    expect(result.employees[0]!.identity.inn).toBe(VALID_INN);
  });

  it('исходное тело не изменяется', async () => {
    pgQuery.mockResolvedValue([{ employee_id: 501, inn_enc: `enc:${VALID_INN}` }]);
    const source = payload();
    const snapshot = structuredClone(source);

    const result = await attachEmployeeInn(source);

    expect(source).toEqual(snapshot);
    expect(result).not.toBe(source);
    expect(result.employees[0]).not.toBe(source.employees[0]);
  });

  it('пустой состав или без employees — без запроса, тело как есть', async () => {
    const empty = { approval: { id: 1 }, employees: [] };
    const noEmployees = { approval: { id: 2 } };

    expect(await attachEmployeeInn(empty)).toBe(empty);
    expect(await attachEmployeeInn(noEmployees)).toBe(noEmployees);
    expect(pgQuery).not.toHaveBeenCalled();
  });
});
