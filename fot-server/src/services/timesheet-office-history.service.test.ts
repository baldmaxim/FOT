import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Журнал окна «Режим табелирования»: курсор и параметры запроса (SQL проверен на проде только чтением). */

const h = vi.hoisted(() => ({
  query: vi.fn(),
  scope: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({ query: h.query }));
vi.mock('./data-scope.service.js', () => ({ resolveAccessibleDepartmentIds: h.scope }));
vi.mock('./employee-timesheet-object.service.js', () => ({
  OFFICE_LABEL: 'Офис',
  loadSkudObjects: vi.fn(async () => new Map()),
}));

const { getTimesheetOfficeHistory, parseHistoryCursor, TIMESHEET_OFFICE_HISTORY_PAGE } = await import(
  './timesheet-office-history.service.js'
);

const REQ = { user: { id: 'u1' } } as never;

beforeEach(() => {
  h.query.mockReset();
  h.scope.mockReset();
  h.scope.mockResolvedValue('all');
});

describe('parseHistoryCursor', () => {
  it('время created_at::text с поясом без минут («+03») — как есть, для ::timestamptz', () => {
    expect(parseHistoryCursor('2026-12-17 10:26:59.035896+03|288625|0'))
      .toEqual({ at: '2026-12-17 10:26:59.035896+03', id: 288625, idx: 0 });
    expect(parseHistoryCursor('2026-12-17 07:26:59+00|1|1000002')).toEqual({ at: '2026-12-17 07:26:59+00', id: 1, idx: 1000002 });
  });

  it('мусор — null (первая страница)', () => {
    expect(parseHistoryCursor(undefined)).toBeNull();
    expect(parseHistoryCursor('abc|1|2')).toBeNull();
    expect(parseHistoryCursor('2026-12-17 10:26:59+03|x|2')).toBeNull();
    expect(parseHistoryCursor('2026-12-17 10:26:59+03|1')).toBeNull();
  });
});

describe('getTimesheetOfficeHistory', () => {
  it('курсор и фильтры уходят параметрами; лишняя строка — признак следующей страницы', async () => {
    const rows = Array.from({ length: TIMESHEET_OFFICE_HISTORY_PAGE + 1 }, (_, index) => ({
      id: 100 - index, idx: 0, at: '2026-12-17T07:26:59.035Z', at_key: `2026-12-17 10:26:59.035896+03`,
      action: 'TIMESHEET_OFFICE_UPDATED', entity_type: 'org_department', entity_id: 'd1',
      d: { office: false, department_name: 'Отдел' }, c: null, employee_id: null, employee_name: null,
      employee_department: null, department_id: 'd1', department_name: 'Отдел', author: 'Автор',
      p_to_mode: null, p_to_object_id: null, p_label: null, p_hours: null, p_period: null, p_reason: null, total: 70,
    }));
    h.query.mockResolvedValue(rows);
    const page = await getTimesheetOfficeHistory(REQ, {
      employeeId: 7, onlyManual: true, cursor: '2026-12-18 01:00:00.5+03|500|3',
    });
    const params = h.query.mock.calls[0][1] as unknown[];
    expect(params.slice(1)).toEqual([7, null, null, true, null, '2026-12-18 01:00:00.5+03', 500, 3, TIMESHEET_OFFICE_HISTORY_PAGE + 1]);
    expect(page.entries).toHaveLength(TIMESHEET_OFFICE_HISTORY_PAGE);
    expect(page.total).toBe(70);
    expect(page.next_cursor).toBe(`2026-12-17 10:26:59.035896+03|${100 - TIMESHEET_OFFICE_HISTORY_PAGE + 1}|0`);
  });

  it('скоуп — список отделов текстом; пустой скоуп — без запроса', async () => {
    h.scope.mockResolvedValueOnce(['d1', 'd2']);
    h.query.mockResolvedValue([]);
    await getTimesheetOfficeHistory(REQ, {});
    expect((h.query.mock.calls[0][1] as unknown[])[5]).toEqual(['d1', 'd2']);

    h.query.mockClear();
    h.scope.mockResolvedValueOnce([]);
    expect(await getTimesheetOfficeHistory(REQ, {})).toEqual({ entries: [], total: 0, next_cursor: null });
    expect(h.query).not.toHaveBeenCalled();
  });
});
