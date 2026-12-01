import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// Вкладка «Уволенные»: выгрузка берёт только выбранных из списка вкладки (чужие и снятые галочки — нет
// ни в файле, ни в журнале), состав — узким режимом fired_in_month, переводы — по скоупу пользователя.

const h = vi.hoisted(() => ({
  accessible: vi.fn(),
  listFired: vi.fn(),
  buildUnified: vi.fn(),
  record: vi.fn(),
  classify: vi.fn(),
  supervisors: vi.fn(),
  monthAllowed: vi.fn(() => true),
}));

vi.mock('../services/data-scope.service.js', () => ({
  resolveAccessibleDepartmentIds: h.accessible,
}));
vi.mock('../services/timesheet-fired-export.service.js', () => ({
  listFiredInMonth: h.listFired,
}));
vi.mock('../services/timesheet-unified-export.service.js', () => ({
  buildUnified1CExport: h.buildUnified,
}));
vi.mock('../services/timesheet-1c-export-log.service.js', () => ({
  recordUnified1CExport: h.record,
  classifyDepartmentCandidates: h.classify,
}));
vi.mock('../services/brigade-supervisors.service.js', () => ({
  listBrigadeSupervisorEmployeeIdsForDepartments: h.supervisors,
}));
vi.mock('../utils/timesheet-month-access.js', () => ({
  isDepartmentMonthAllowed: h.monthAllowed,
  monthAccessFromUser: vi.fn(() => ({})),
  DEPARTMENT_MONTH_FORBIDDEN_MESSAGE: 'Месяц недоступен',
}));

import { exportTimesheetFiredUnified, listTimesheetFired } from './timesheet-fired-export.controller.js';

const BRIGADE = '00000000-0000-0000-0000-0000000000b1';
const OTHER = '00000000-0000-0000-0000-0000000000b2';

const fired = (employeeId: number, departmentId: string, isContractor = false) => ({
  employee_id: employeeId,
  full_name: `Сотрудник ${employeeId}`,
  dismissal_date: '2026-11-05',
  department_id: departmentId,
  department_name: 'бр.Тестовая',
  is_contractor: isContractor,
});

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    ended: undefined as unknown,
    headersSent: false,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    setHeader(name: string, value: string) { this.headers[name] = value; return this; },
    end(payload: unknown) { this.ended = payload; return this; },
  };
  return res;
};

const post = async (body: Record<string, unknown>) => {
  const res = makeRes();
  await exportTimesheetFiredUnified(
    { body, query: {}, user: { id: 'user-1' } } as unknown as AuthenticatedRequest,
    res as unknown as Response,
  );
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.accessible.mockResolvedValue('all');
  h.monthAllowed.mockReturnValue(true);
  h.listFired.mockResolvedValue([fired(1, BRIGADE), fired(2, BRIGADE), fired(3, OTHER, true)]);
  h.supervisors.mockResolvedValue(new Set<number>());
  h.buildUnified.mockResolvedValue({
    buffer: Buffer.from('xlsx'),
    rows: [{ oneCRow: { employeeId: 1 } }],
    bucketedEmployeeIds: new Set([1, 3]),
    dataEmployeeIds: new Set([1, 3]),
  });
  h.classify.mockReturnValue([]);
  h.record.mockResolvedValue('log-1');
});

describe('GET /api/timesheet/fired', () => {
  it('отдаёт список месяца по скоупу пользователя', async () => {
    h.accessible.mockResolvedValue([BRIGADE]);
    const res = makeRes();
    await listTimesheetFired(
      { query: { month: '2026-11' }, user: { id: 'user-1' } } as unknown as AuthenticatedRequest,
      res as unknown as Response,
    );
    expect(res.statusCode).toBe(200);
    expect(h.listFired).toHaveBeenCalledWith('2026-11-01', [BRIGADE]);
  });

  it('некорректный месяц → 400, без доступа к отделам → 403', async () => {
    const bad = makeRes();
    await listTimesheetFired(
      { query: { month: '2026-13' }, user: { id: 'user-1' } } as unknown as AuthenticatedRequest,
      bad as unknown as Response,
    );
    expect(bad.statusCode).toBe(400);

    h.accessible.mockResolvedValue([]);
    const denied = makeRes();
    await listTimesheetFired(
      { query: { month: '2026-11' }, user: { id: 'user-1' } } as unknown as AuthenticatedRequest,
      denied as unknown as Response,
    );
    expect(denied.statusCode).toBe(403);
    expect(h.listFired).not.toHaveBeenCalled();
  });

  it('отдельский скоуп — окно месяцев как у общего экспорта', async () => {
    h.accessible.mockResolvedValue([BRIGADE]);
    h.monthAllowed.mockReturnValue(false);
    const res = makeRes();
    await listTimesheetFired(
      { query: { month: '2026-11' }, user: { id: 'user-1' } } as unknown as AuthenticatedRequest,
      res as unknown as Response,
    );
    expect(res.statusCode).toBe(403);
    expect(h.listFired).not.toHaveBeenCalled();
  });
});

describe('POST /api/timesheet/export-fired-unified', () => {
  it('в файл и журнал — только выбранные из списка вкладки', async () => {
    // 2 не выбран, 99 — не из списка (чужой отдел или не уволен в месяце).
    const res = await post({ month: '2026-11', employee_ids: [1, 3, 99] });
    expect(res.statusCode).toBe(200);

    const params = h.buildUnified.mock.calls[0][0];
    expect([...params.memberByEmp.entries()]).toEqual([[1, BRIGADE], [3, OTHER]]);
    expect(params.rosterMode).toBe('fired_in_month');
    expect(params.rangeArg).toBe('FULL');
    expect(params.month).toBe('2026-11');

    const classifyInput = h.classify.mock.calls[0][0];
    expect(classifyInput.candidates.map((c: { employeeId: number }) => c.employeeId)).toEqual([1, 3]);
    expect(classifyInput.candidates.every((c: { source: string }) => c.source === 'dismissal')).toBe(true);

    const entry = h.record.mock.calls[0][2];
    expect(entry.source).toBe('hr_fired');
    expect(entry.periodStart).toBe('2026-11-01');
    expect(entry.periodEnd).toBe('2026-11-30');
    expect(entry.departmentIds).toEqual([BRIGADE, OTHER]);
    expect(entry.fileName).toBe('Единый_1С_уволенные_Ноябрь_2026.xlsx');
    expect(res.ended).toEqual(Buffer.from('xlsx'));
  });

  it('полный доступ — переводы всех частей (person-origin)', async () => {
    await post({ month: '2026-11', employee_ids: [1, 3] });
    const params = h.buildUnified.mock.calls[0][0];
    expect([...params.personOriginEmployeeIds]).toEqual([1, 3]);
    expect(params.scopeDeptIds).toEqual([BRIGADE, OTHER]);
  });

  it('отдельский скоуп — только части в доступных отделах', async () => {
    h.accessible.mockResolvedValue([BRIGADE]);
    h.listFired.mockResolvedValue([fired(1, BRIGADE)]);
    await post({ month: '2026-11', employee_ids: [1] });
    const params = h.buildUnified.mock.calls[0][0];
    expect(params.personOriginEmployeeIds.size).toBe(0);
    expect(params.scopeDeptIds).toEqual([BRIGADE]);
    expect(h.listFired).toHaveBeenCalledWith('2026-11-01', [BRIGADE]);

    // Тот же набор параметров в настоящей раскладке: часть до перевода в недоступном отделе отброшена.
    const { groupEmployeesByDepartment } = await vi.importActual<typeof import('../services/timesheet-unified-export.service.js')>(
      '../services/timesheet-unified-export.service.js',
    );
    const buckets = groupEmployeesByDepartment(
      params.memberByEmp,
      new Map([[1, [
        { deptId: OTHER, from: null, toExclusive: '2026-11-03' },
        { deptId: BRIGADE, from: '2026-11-03', toExclusive: null },
      ]]]),
      params.scopeDeptIds,
      params.personOriginEmployeeIds,
    );
    expect(buckets.map(bucket => bucket.deptId)).toEqual([BRIGADE]);
    expect(buckets[0].windows.get(1)).toEqual([{ from: '2026-11-03', toExclusive: null }]);
  });

  it('все выбранные из одного отдела — его название в имени файла', async () => {
    h.listFired.mockResolvedValue([
      { ...fired(1, BRIGADE), department_name: 'ЛИНИЯ-Общестрой' },
      { ...fired(2, BRIGADE), department_name: 'ЛИНИЯ-Общестрой' },
      { ...fired(3, OTHER), department_name: 'бр.Кучкоров А.Б./бр.Тест' },
    ]);
    await post({ month: '2026-11', employee_ids: [1, 2] });
    expect(h.record.mock.calls[0][2].fileName).toBe('Единый_1С_уволенные_ЛИНИЯ-Общестрой_Ноябрь_2026.xlsx');

    await post({ month: '2026-11', employee_ids: [3] });
    expect(h.record.mock.calls[1][2].fileName).toBe('Единый_1С_уволенные_бр.Кучкоров А.Б._бр.Тест_Ноябрь_2026.xlsx');
  });

  it('ничего из списка не выбрано → 400, файл не собирается', async () => {
    const res = await post({ month: '2026-11', employee_ids: [99] });
    expect(res.statusCode).toBe(400);
    expect(h.buildUnified).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it('журнал не записался — файла нет (500)', async () => {
    h.record.mockRejectedValue(new Error('check violation'));
    const res = await post({ month: '2026-11', employee_ids: [1] });
    expect(res.statusCode).toBe(500);
    expect(res.ended).toBeUndefined();
  });
});
