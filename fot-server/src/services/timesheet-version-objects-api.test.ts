import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Объект табелирования в ответе /timesheets/{id}/objects для 1С. Новые снимки хранят поле, у старых (до
 * 03.12.2026) оно вычисляется из режима и строк той же редакции — без новой редакции.
 */

const { pgQuery, resolveModes } = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  resolveModes: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({ query: pgQuery }));
vi.mock('./timesheet-export-mode.service.js', () => ({
  resolveExportModes: resolveModes,
  CURRENT_ACTIVITY_ADDRESS: 'Текущая деятельность',
  DEFAULT_EXPORT_MODE: { mode: 'skud', pinnedObjectId: null, source: 'legacy_default' },
}));

const { withTimesheetObjects } = await import('./timesheet-version-objects-api.js');

type Mode = 'skud' | 'object' | 'current_activity';
const row = (objectId: string | null, key: string, name: string, address: string) => ({
  object_id: objectId, object_key: key, object_name: name, object_address: address,
  total_hours: 8, days: { '2026-11-03': 8 },
});
const employee = (id: number, mode: Mode, objects: ReturnType<typeof row>[], extra: Record<string, unknown> = {}) => ({
  employee_id: id, full_name: `Сотрудник ${id}`, mode, total_hours: objects.length * 8, objects, ...extra,
});
const OFFICE = { mode: 'office', object: { key: 'office', id: null, name: 'Офис', address: null } };
const UNKNOWN = { mode: 'object', object: { key: 'unknown', id: null, name: 'Не определён', address: null } };

beforeEach(() => {
  pgQuery.mockReset();
  resolveModes.mockReset();
});

describe('withTimesheetObjects', () => {
  it('поле из снимка — как есть, без запросов; стоит после режима, до часов', async () => {
    const stored = { mode: 'object', object: { key: 'obj-a', id: 'obj-a', name: 'ЖК А', address: 'ЖК А, адрес' } };
    const [result] = await withTimesheetObjects(
      { employees: [employee(1, 'object', [], { timesheet_object: stored })] as never },
      '2026-11-01',
    );
    expect(result!.timesheet_object).toEqual(stored);
    expect(Object.keys(result!)).toEqual(['employee_id', 'full_name', 'mode', 'timesheet_object', 'total_hours', 'objects']);
    expect(resolveModes).not.toHaveBeenCalled();
    expect(pgQuery).not.toHaveBeenCalled();
  });

  it('старый снимок: режим и строки той же редакции', async () => {
    const result = await withTimesheetObjects({
      employees: [
        employee(1, 'skud', [row('obj-a', 'obj-a', 'ЖК А', 'ЖК А, адрес'), row('obj-b', 'obj-b', 'ЖК Б', 'ЖК Б, адрес')]),
        employee(2, 'current_activity', [row(null, '__current_activity__', 'Текущая деятельность', 'Текущая деятельность')]),
        employee(3, 'object', [row('obj-a', 'obj-a', 'ЖК А', 'ЖК А, адрес')]),
        employee(4, 'object', [row('off-1', 'off-1', 'Офис Б', 'Текущая деятельность')]),
        employee(5, 'object', [row(null, '__unknown_object__', 'Не определён', '')]),
      ] as never,
    }, '2026-11-01');

    expect(result.map(item => item.timesheet_object)).toEqual([
      { mode: 'skud', object: null },
      OFFICE,
      { mode: 'object', object: { key: 'obj-a', id: 'obj-a', name: 'ЖК А', address: 'ЖК А, адрес' } },
      OFFICE,
      UNKNOWN,
    ]);
    expect(resolveModes).not.toHaveBeenCalled();
  });

  it('старый снимок, «объект» без часов: объект месяца редакции из фиксации', async () => {
    resolveModes.mockResolvedValue(new Map([
      [6, { mode: 'object', pinnedObjectId: 'obj-c', source: 'employee_explicit' }],
      [7, { mode: 'skud', pinnedObjectId: null, source: 'legacy_default' }],
    ]));
    pgQuery.mockResolvedValue([{ id: 'obj-c', name: 'ЖК В', alt_name: 'ЖК В, адрес' }]);

    const result = await withTimesheetObjects(
      { employees: [employee(6, 'object', []), employee(7, 'object', [])] as never },
      '2026-11-16',
    );

    expect(resolveModes).toHaveBeenCalledWith([6, 7], undefined, { month: '2026-11-16' });
    expect(pgQuery.mock.calls[0]![1]).toEqual([['obj-c']]);
    expect(result.map(item => item.timesheet_object)).toEqual([
      { mode: 'object', object: { key: 'obj-c', id: 'obj-c', name: 'ЖК В', address: 'ЖК В, адрес' } },
      // Месяц отдал другой режим — режим снимка главнее, объект не угадываем.
      UNKNOWN,
    ]);
  });
});
