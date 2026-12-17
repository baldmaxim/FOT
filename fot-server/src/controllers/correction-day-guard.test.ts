import { beforeEach, describe, expect, it, vi } from 'vitest';

const { scopeMock, timesheetAccessMock, writeScopeMock, locksMock } = vi.hoisted(() => ({
  scopeMock: vi.fn(async () => 'department' as string | null),
  timesheetAccessMock: vi.fn(async () => true),
  writeScopeMock: vi.fn(async () => false),
  locksMock: vi.fn(async () => new Map()),
}));
vi.mock('../services/timesheet-scope.service.js', () => ({ resolveTimesheetScope: scopeMock }));
vi.mock('./timesheet.controller.js', () => ({ canAccessEmployeeForTimesheetDate: timesheetAccessMock }));
vi.mock('../services/data-scope.service.js', () => ({ canWriteEmployeeInScope: writeScopeMock }));
vi.mock('../services/timesheet-lock.service.js', () => ({ findApprovalLocksForEmployeeDates: locksMock }));

import { canRemoveFromDays, canViewDay, checkDaysEditable } from './correction-day-guard.js';

const req = (user: Record<string, unknown> = {}): never => ({ user: { id: 'u', is_admin: false, ...user } } as never);
const DEC = [{ employeeId: 10, workDate: '2026-12-16' }, { employeeId: 20, workDate: '2026-12-20' }];

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-17T10:00:00+03:00'));
  scopeMock.mockResolvedValue('department');
  timesheetAccessMock.mockResolvedValue(true);
  writeScopeMock.mockResolvedValue(false);
  locksMock.mockResolvedValue(new Map());
});

describe('checkDaysEditable', () => {
  it('все дни доступны на правку — null', async () => {
    expect(await checkDaysEditable(req(), DEC)).toBeNull();
    expect(timesheetAccessMock).toHaveBeenCalledWith(expect.anything(), 10, '2026-12-16', true);
    expect(timesheetAccessMock).toHaveBeenCalledWith(expect.anything(), 20, '2026-12-20', true);
  });

  it('один чужой день — отказ', async () => {
    timesheetAccessMock.mockImplementation(async (_r: unknown, employeeId: number) => employeeId !== 20);
    expect(await checkDaysEditable(req(), DEC)).toMatch(/Нет доступа/);
  });

  it('месяц вне окна табеля — отказ без проверки сотрудников', async () => {
    const result = await checkDaysEditable(req(), [{ employeeId: 10, workDate: '2025-01-10' }]);
    expect(result).not.toBeNull();
    expect(timesheetAccessMock).not.toHaveBeenCalled();
  });

  it('админ — окно месяцев не ограничивает', async () => {
    expect(await checkDaysEditable(req({ is_admin: true }), [{ employeeId: 10, workDate: '2025-01-10' }])).toBeNull();
  });
});

describe('canViewDay', () => {
  it('заместитель без кадрового скоупа видит день табеля, который ведёт', async () => {
    writeScopeMock.mockResolvedValue(false);
    timesheetAccessMock.mockResolvedValue(true);
    expect(await canViewDay(req(), DEC[0])).toBe(true);
    expect(timesheetAccessMock).toHaveBeenCalledWith(expect.anything(), 10, '2026-12-16', false);
  });

  it('ни скоупа, ни табеля — нет', async () => {
    timesheetAccessMock.mockResolvedValue(false);
    expect(await canViewDay(req(), DEC[0])).toBe(false);
  });
});

describe('canRemoveFromDays', () => {
  it('закрытая подача на любом дне — нельзя', async () => {
    locksMock.mockResolvedValue(new Map([['20|2026-12-20', { id: 1, status: 'submitted', start_date: '2026-12-16', end_date: '2026-12-31' }]]));
    expect(await canRemoveFromDays(req(), DEC)).toBe(false);
  });

  it('все дни свои и открыты — можно', async () => {
    expect(await canRemoveFromDays(req(), DEC)).toBe(true);
  });

  it('без дней — нельзя', async () => {
    expect(await canRemoveFromDays(req(), [])).toBe(false);
  });
});
