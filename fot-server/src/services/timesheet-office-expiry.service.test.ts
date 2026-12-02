import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Окончание периода окна «Режим табелирования» (миграция 392): после фиксации последнего месяца
 * назначение снимается, как «Снять» в окне; до фиксации и при выключенном расчёте — нет.
 */

const h = vi.hoisted(() => ({
  clientQuery: vi.fn(),
  state: vi.fn(),
  contractors: vi.fn(),
  enforce: vi.fn(),
  writeAudit: vi.fn(),
  recompute: vi.fn(),
  invalidateCaches: vi.fn(),
  cacheClear: vi.fn(),
}));

vi.mock('../middleware/cacheResponse.js', () => ({ invalidateCaches: h.invalidateCaches }));
vi.mock('./employee-cache.service.js', () => ({ employeeCache: { clear: h.cacheClear } }));
vi.mock('./employee-timesheet-object-auto.service.js', () => ({
  withModeSnapshot: async (fn: (client: unknown) => Promise<unknown>) => fn({ query: h.clientQuery }),
}));
vi.mock('./employee-timesheet-object.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./employee-timesheet-object.service.js')>()),
  readTimesheetObjectState: h.state,
  loadContractorDepartmentIds: h.contractors,
}));
vi.mock('./timesheet-office-rule.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./timesheet-office-rule.js')>()),
  enforceOfficeForDepartments: h.enforce,
  writeOfficeAudit: h.writeAudit,
}));
vi.mock('./timesheet-object-recompute.service.js', () => ({ recomputeTimesheetObjectsNow: h.recompute }));

const { expireTimesheetWindowPeriods } = await import('./timesheet-office-expiry.service.js');

const NOW = new Date('2027-01-01T04:20:00+03:00');
const DEPT = '11111111-1111-4111-8111-111111111111';
const PIN_DEPT = '33333333-3333-4333-8333-333333333333';
const CONTRACTOR_DEPT = '22222222-2222-4222-8222-222222222222';

function setup(options: {
  departments?: Array<{ id: string; valid_from: string; valid_to: string }>;
  pins?: Array<Record<string, unknown>>;
  removedPins?: number[];
  members?: number[];
  stale?: number;
} = {}) {
  h.clientQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('DELETE FROM timesheet_window_pin_periods p')) return { rows: [], rowCount: options.stale ?? 0 };
    if (sql.includes('FROM timesheet_office_departments tod') && sql.includes('valid_to <')) {
      return { rows: options.departments ?? [] };
    }
    if (sql.includes('FROM timesheet_window_pin_periods p') && sql.includes('JOIN employees e')) {
      return { rows: options.pins ?? [] };
    }
    if (sql.includes("SET timesheet_export_set_by = 'auto'")) {
      return { rows: (options.removedPins ?? []).map(id => ({ id })) };
    }
    if (sql.includes('DELETE FROM timesheet_office_departments')) {
      return { rows: (options.departments ?? []).map(row => ({ id: row.id, name: 'Гарантийный отдел' })) };
    }
    if (sql.includes('SELECT e.id FROM employees e')) return { rows: (options.members ?? []).map(id => ({ id })) };
    return { rows: [] };
  });
}

beforeEach(() => {
  Object.values(h).forEach(fn => fn.mockReset());
  h.state.mockResolvedValue({ enabled: true, baseline_month: '2026-08-01', frozen_month: '2026-12-01' });
  h.contractors.mockResolvedValue([CONTRACTOR_DEPT]);
  h.enforce.mockResolvedValue([]);
  h.writeAudit.mockResolvedValue(undefined);
  h.recompute.mockResolvedValue([]);
  setup();
});

describe('expireTimesheetWindowPeriods', () => {
  it('расчёт выключен — ничего не трогает', async () => {
    h.state.mockResolvedValue({ enabled: false, baseline_month: '2026-08-01', frozen_month: '2026-12-01' });
    await expect(expireTimesheetWindowPeriods(NOW)).resolves.toEqual({
      departments: 0, employees: 0, members: 0, recomputed: 0, stale: 0,
    });
    expect(h.clientQuery).not.toHaveBeenCalled();
  });

  it('кончился период «по» прошлый месяц и он зафиксирован: отдел и личное назначение сняты, «Офис» отдела, пересчёт, аудит', async () => {
    setup({
      departments: [{ id: DEPT, valid_from: '2026-11-01', valid_to: '2026-12-01' }],
      pins: [{
        id: 40, full_name: 'Галкин', org_department_id: PIN_DEPT, mode: 'object', object_id: 'obj-wave',
        valid_from: '2026-10-01', valid_to: '2026-12-01',
      }],
      removedPins: [40],
      members: [51, 52],
      stale: 2,
    });
    h.enforce.mockResolvedValue([
      { employeeId: 40, fullName: 'Галкин', departmentId: PIN_DEPT, fromMode: 'object', fromObjectId: 'obj-wave', fromSetBy: 'auto' },
    ]);
    h.recompute.mockResolvedValue([51]);

    const result = await expireTimesheetWindowPeriods(NOW);

    expect(result).toEqual({ departments: 1, employees: 1, members: 1, recomputed: 1, stale: 2 });
    // Кандидаты: valid_to < текущего месяца и не позже зафиксированного.
    const select = h.clientQuery.mock.calls.find(([sql]) => String(sql).includes('FROM timesheet_office_departments tod'));
    expect(select?.[1]).toEqual(['2027-01-01', '2026-12-01']);
    expect(h.enforce).toHaveBeenCalledWith(expect.anything(), [PIN_DEPT], [CONTRACTOR_DEPT]);
    expect(h.recompute).toHaveBeenCalledWith(expect.anything(), [40, 51, 52], expect.objectContaining({
      reason: 'period_expired', userId: null, now: NOW,
    }));
    const [, entries, actor] = h.writeAudit.mock.calls[0];
    expect(actor).toEqual({ req: null, userId: null });
    expect(entries.map((entry: { entityType: string; entityId: string }) => `${entry.entityType}:${entry.entityId}`))
      .toEqual(['employee:40', `org_department:${DEPT}`, 'employee:40']);
    expect(entries[0].details).toMatchObject({ reason: 'period_expired', action: 'remove', valid_to: '2026-12' });
    expect(entries[1].details).toMatchObject({ office: false, reason: 'period_expired', valid_from: '2026-11' });
    expect(h.cacheClear).toHaveBeenCalled();
    expect(h.invalidateCaches).toHaveBeenCalled();
  });

  it('кончившихся нет — только уборка строк периода без назначения, без аудита и пересчёта', async () => {
    setup({ stale: 1 });
    await expect(expireTimesheetWindowPeriods(NOW)).resolves.toEqual({
      departments: 0, employees: 0, members: 0, recomputed: 0, stale: 1,
    });
    expect(h.writeAudit).not.toHaveBeenCalled();
    expect(h.recompute).not.toHaveBeenCalled();
    expect(h.invalidateCaches).not.toHaveBeenCalled();
  });
});
