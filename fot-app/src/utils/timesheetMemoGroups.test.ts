import { describe, expect, it } from 'vitest';

import type { IApprovalAttachment, ITimesheetMemoGroup } from '../services/timesheetApprovalService';
import { countMemoFiles, filterMemoGroupsForTable, formatMemoGroupTitle, memoGroupsForDay } from './timesheetMemoGroups';

const file = (id: number): IApprovalAttachment => ({
  document_id: id, file_name: `${id}.pdf`, file_size: 1, mime_type: 'application/pdf', r2_key: 'k',
  uploaded_by: 'u', uploaded_by_name: null, created_at: '2026-12-01T00:00:00.000Z', kind: 'weekend_memo',
});

const group = (over: Partial<ITimesheetMemoGroup>): ITimesheetMemoGroup => ({
  approval_id: 1, kind: 'personal', owner_name: 'Владимиров И.И.', manager_employee_id: 1001,
  start_date: '2026-11-01', end_date: '2026-11-15', status: 'draft', employee_ids: [1001, 1697], files: [file(1)],
  ...over,
});

// Ноябрь «ЛИНИЯ-Общестрой»: служебки отдела и две половины личного табеля Владимирова.
const NOV = [
  group({
    approval_id: 10, kind: 'department', owner_name: 'ЛИНИЯ-Общестрой', manager_employee_id: null,
    end_date: '2026-11-30', employee_ids: null, files: [file(5)],
  }),
  group({ approval_id: 2888, files: [file(1), file(2)] }),
  group({ approval_id: 3013, start_date: '2026-11-16', end_date: '2026-11-30', files: [file(3), file(4)] }),
  group({ approval_id: 4000, owner_name: 'Другой руководитель', manager_employee_id: 7, employee_ids: [7, 8] }),
];

describe('filterMemoGroupsForTable', () => {
  it('отдел — всегда; личный табель — если его сотрудник в строках табеля', () => {
    const groups = filterMemoGroupsForTable(NOV, new Set([1697, 46]));
    expect(groups.map(g => g.approval_id)).toEqual([10, 2888, 3013]);
    expect(countMemoFiles(groups)).toBe(5);
  });

  it('группы без файлов не показываются', () => {
    expect(filterMemoGroupsForTable([group({ files: [] })], new Set([1697]))).toEqual([]);
  });
});

describe('memoGroupsForDay', () => {
  it('Спичак 21.11: служебки второй половины личного табеля, без первой; служебки отдела — не в окне дня', () => {
    expect(memoGroupsForDay(NOV, 1697, '2026-11-21').map(g => g.approval_id)).toEqual([3013]);
  });

  it('Спичак 07.11: первая половина; сотрудник не из табеля руководителя — пусто', () => {
    expect(memoGroupsForDay(NOV, 1697, '2026-11-07').map(g => g.approval_id)).toEqual([2888]);
    expect(memoGroupsForDay(NOV, 46, '2026-11-07')).toEqual([]);
  });

  it('день вне периода — пусто', () => {
    expect(memoGroupsForDay(NOV, 1697, '2026-12-01')).toEqual([]);
  });

  it('окно дня ⊆ блок табеля: те же группы, те же файлы', () => {
    const table = filterMemoGroupsForTable(NOV, new Set([1697]));
    for (const day of ['2026-11-07', '2026-11-21']) {
      for (const g of memoGroupsForDay(NOV, 1697, day)) expect(table).toContain(g);
    }
  });
});

describe('formatMemoGroupTitle', () => {
  it('владелец · период · статус', () => {
    expect(formatMemoGroupTitle(NOV[1])).toBe('Владимиров И.И. · 1–15 ноя 2026 · Черновик');
  });
});
