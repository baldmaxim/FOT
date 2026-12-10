import { describe, expect, it } from 'vitest';

import { copyInitialPicks, documentCopyFields, withKeptMonth } from './documentCopy';

describe('«Копировать» доплату или удержание', () => {
  const row = { id: 900, employee_id: 42, full_name: 'Иванов Иван', department: 'ЛИНИЯ', position: undefined };

  it('сотрудник строки выбран со своей пустой суммой (берёт «Сумму всем»), поля окна — свои', () => {
    expect(copyInitialPicks(row, { can_edit: true })).toEqual([{
      candidate: { id: 42, full_name: 'Иванов Иван', department: 'ЛИНИЯ', position: null, can_edit: true },
      amount: '',
    }]);
    expect(copyInitialPicks(undefined, { can_edit: true })).toEqual([]);
  });

  it('файлы исходного — только оставленные; нечего переносить — обычное добавление', () => {
    expect(documentCopyFields(900, [{ id: 5 }, { id: 7 }])).toEqual({ copy_from_id: 900, copy_file_ids: [5, 7] });
    expect(documentCopyFields(900, [])).toEqual({});
    expect(documentCopyFields(null, [{ id: 5 }])).toEqual({});
  });

  it('месяц исходного вне списка окна — остаётся в списке последним', () => {
    expect(withKeptMonth(['2026-11', '2026-12'], '2025-01')).toEqual(['2026-11', '2026-12', '2025-01']);
    expect(withKeptMonth(['2026-11', '2026-12'], '2026-12')).toEqual(['2026-11', '2026-12']);
    expect(withKeptMonth(['2026-11'], null)).toEqual(['2026-11']);
  });
});
