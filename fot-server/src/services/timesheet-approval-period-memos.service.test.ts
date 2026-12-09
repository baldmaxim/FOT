import { describe, expect, it, vi, beforeEach } from 'vitest';

/**
 * «Весь месяц» собирает «Файлы табеля» обеих половин: файл заявления на 10–20.11 приходит из каждой
 * половины своими днями — в списке одна строка, дни и сотрудники объединены, служебки не сливаются.
 */

const { listPeriodMock } = vi.hoisted(() => ({ listPeriodMock: vi.fn() }));

vi.mock('../config/postgres.js', () => ({ query: vi.fn(async () => []), queryOne: vi.fn(), withTransaction: vi.fn() }));
vi.mock('./r2.service.js', () => ({ r2Service: { isEnabledAsync: vi.fn(async () => false), generateDownloadUrl: vi.fn() } }));
vi.mock('./timesheet-approval-attachments.service.js', async (importActual) => ({
  ...(await importActual<typeof import('./timesheet-approval-attachments.service.js')>()),
  listApprovalPeriodAttachments: listPeriodMock,
}));

import type { IApprovalAttachment } from './timesheet-approval-attachments.service.js';
import { listOverlappingPeriodAttachments } from './timesheet-approval-period-memos.service.js';

const base = (over: Partial<IApprovalAttachment>): IApprovalAttachment => ({
  document_id: 1, file_name: 'f.pdf', file_size: 1, mime_type: 'application/pdf', r2_key: 'k',
  uploaded_by: 'u', uploaded_by_name: null, created_at: '2026-11-10T00:00:00.000Z', ...over,
});

const FIRST = { id: 2888, start_date: '2026-11-01', end_date: '2026-11-15', status: 'draft' };
const SECOND = { id: 3013, start_date: '2026-11-16', end_date: '2026-11-30', status: 'draft' };

beforeEach(() => listPeriodMock.mockReset());

describe('listOverlappingPeriodAttachments', () => {
  it('одна подача — её список как есть', async () => {
    const only = [base({ document_id: 5, kind: 'weekend_memo' })];
    listPeriodMock.mockResolvedValueOnce(only);
    expect(await listOverlappingPeriodAttachments([FIRST])).toBe(only);
  });

  it('файл заявления из обеих половин — одна строка, дни и сотрудники объединены', async () => {
    const ivanov = { employee_id: 100, employee_name: 'Иванов', employee_position: null };
    const petrov = { employee_id: 200, employee_name: 'Петров', employee_position: null };
    listPeriodMock
      .mockResolvedValueOnce([
        base({ document_id: 1, kind: 'weekend_memo', approval_id: 2888 }),
        base({ document_id: 40, kind: 'leave_request', sources: ['leave_request'], work_dates: ['2026-11-10', '2026-11-15'], work_date: '2026-11-10', employees: [petrov], employee_id: 200, employee_name: 'Петров' }),
      ])
      .mockResolvedValueOnce([
        base({ document_id: 3, kind: 'weekend_memo', approval_id: 3013 }),
        base({ document_id: 40, kind: 'leave_request', sources: ['leave_request'], work_dates: ['2026-11-16', '2026-11-20'], work_date: '2026-11-16', employees: [ivanov], employee_id: 100, employee_name: 'Иванов' }),
      ]);

    const list = await listOverlappingPeriodAttachments([FIRST, SECOND]);

    expect(list.map(a => a.document_id)).toEqual([1, 3, 40]);
    const leave = list.find(a => a.document_id === 40)!;
    expect(leave.work_dates).toEqual(['2026-11-10', '2026-11-15', '2026-11-16', '2026-11-20']);
    expect(leave.work_date).toBe('2026-11-10');
    expect(leave.employees?.map(e => e.employee_id)).toEqual([100, 200]);
    expect(leave.employee_name).toBe('Иванов');
    // Служебки не сливаются: каждая со своей подачей.
    expect(list.filter(a => a.kind === 'weekend_memo').map(a => a.approval_id)).toEqual([2888, 3013]);
  });
});
