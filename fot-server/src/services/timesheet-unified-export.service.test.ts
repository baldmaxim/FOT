import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  fetchEmps: vi.fn(),
  slice: vi.fn(),
  buildWorkbook: vi.fn(),
  writeBuffer: vi.fn(),
  segments: vi.fn(),
  buildRows: vi.fn(),
  fromTemplate: vi.fn(),
  classify: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({ query: h.pgQuery, queryOne: vi.fn() }));
vi.mock('./timesheet-export.service.js', () => ({
  fetchTimesheetDataForEmployees: h.fetchEmps,
  sliceTimesheetDataByEmployees: h.slice,
}));
vi.mock('./timesheet-1c-unified.service.js', () => ({
  buildUnified1CWorkbookWithRows: h.buildWorkbook,
  buildUnified1CRows: h.buildRows,
}));
vi.mock('./timesheet-excel.service.js', () => ({
  writeTimesheetWorkbookBuffer: h.writeBuffer,
  buildUnified1CWorkbookFromTemplate: h.fromTemplate,
}));
vi.mock('./timesheet-fired-export.service.js', () => ({ classifyPortalExportRoster: h.classify }));
vi.mock('./timesheet-department-assignments.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./timesheet-department-assignments.service.js')>();
  return {
    resolveTimesheetDateRange: actual.resolveTimesheetDateRange,
    resolveTimesheetPeriodRange: actual.resolveTimesheetPeriodRange,
    resolveTransferSegmentsInPeriod: h.segments,
    buildTransferSegments: actual.buildTransferSegments,
  };
});

import { buildTransferSegments } from './timesheet-department-assignments.service.js';
import {
  buildPortalUnified1CBuffer,
  buildUnified1CBuffer,
  buildUnified1CExport,
  groupEmployeesByDepartment,
  parseStrictExportPeriod,
} from './timesheet-unified-export.service.js';

beforeEach(() => {
  vi.clearAllMocks();
  h.pgQuery.mockResolvedValue([{ id: 'D1', name: 'бр. Первая' }]);
  h.fetchEmps.mockResolvedValue({ bulk: true });
  h.slice.mockImplementation((_bulk: unknown, ids: number[], name: string, deptId: string | null) => ({
    ids, name, deptId, employees: ids.map(id => ({ id })),
  }));
  h.buildWorkbook.mockResolvedValue({ workbook: {}, rows: [] });
  h.writeBuffer.mockResolvedValue(Buffer.from('xlsx'));
  h.segments.mockResolvedValue(new Map());
  h.buildRows.mockImplementation(async (data: Array<{ ids: number[] }>) => data.map(d => ({ rowOf: d.ids })));
  h.fromTemplate.mockResolvedValue({ workbook: true });
  h.classify.mockResolvedValue({ firedInPeriod: new Set(), plannedInMonth: new Set() });
});

describe('parseStrictExportPeriod', () => {
  const ok = { month: '2026-07', from: '2026-07-01', to: '2026-07-15' };

  it('корректный период разбирается, суффикс отражает половину месяца', () => {
    const result = parseStrictExportPeriod(ok);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.period).toMatchObject({
      year: 2026, mon: 7, startDate: '2026-07-01', endDate: '2026-07-15', segmentSuffix: '_1-15',
    });
  });

  it('полный месяц → пустой суффикс', () => {
    const result = parseStrictExportPeriod({ month: '2026-07', from: '2026-07-01', to: '2026-07-31' });
    expect(result.ok && result.period.segmentSuffix).toBe('');
  });

  it.each([
    ['без from/to', { month: '2026-07' }],
    ['обратный порядок дат', { month: '2026-07', from: '2026-07-15', to: '2026-07-01' }],
    ['дата вне месяца', { month: '2026-07', from: '2026-06-01', to: '2026-07-15' }],
    ['несуществующая дата', { month: '2026-02', from: '2026-02-01', to: '2026-02-30' }],
    ['битый month', { month: '2026-13', from: '2026-13-01', to: '2026-13-15' }],
  ])('%s → ошибка, а не полный месяц', (_label, body) => {
    expect(parseStrictExportPeriod(body).ok).toBe(false);
  });
});

describe('buildUnified1CBuffer', () => {
  const period = {
    month: '2026-07',
    rangeArg: { startDate: '2026-07-01', endDate: '2026-07-31' } as const,
    scopeDeptIds: ['D1', 'D2'],
    personOriginEmployeeIds: new Set<number>(),
  };

  it('группирует сотрудников по отделам и делает ОДИН bulk-прогон', async () => {
    h.pgQuery.mockResolvedValue([{ id: 'D1', name: 'бр. Первая' }, { id: 'D2', name: 'бр. Вторая' }]);
    await buildUnified1CBuffer({
      ...period,
      memberByEmp: new Map([[1, 'D1'], [2, 'D2'], [3, 'D1']]),
      exemptEmployeeIds: new Set([9]),
    });

    expect(h.fetchEmps).toHaveBeenCalledTimes(1);
    const call = h.fetchEmps.mock.calls[0];
    expect(call[1]).toEqual([1, 2, 3]);
    expect(call[4]).toBe('actual');
    expect(call[5]).toBe(true);
    expect(call[6]).toEqual({
      excludeZeroActivity: true,
      exemptEmployeeIds: new Set([9]),
      fillPlannedDismissal: true,
      excludePlannedDismissal: true,
    });

    expect(h.slice).toHaveBeenCalledTimes(2);
    expect(h.slice.mock.calls[0].slice(1)).toEqual([[1, 3], 'бр. Первая', 'D1', undefined]);
    expect(h.slice.mock.calls[1].slice(1)).toEqual([[2], 'бр. Вторая', 'D2', undefined]);
    expect(h.segments).toHaveBeenCalledWith([1, 2, 3], '2026-07-01', '2026-07-31');
  });

  it('назначенные в окне «Режим табелирования» месяца — в exempt фильтра «пустых»', async () => {
    h.pgQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('AS emp_window_pin')) {
        return [
          { employee_id: 2, emp_mode: 'object', emp_object_id: 'o-dom', emp_window_pin: true, dept_current_activity: false },
          { employee_id: 3, emp_mode: 'object', emp_object_id: 'o-dom', emp_set_by: 'auto', emp_window_pin: false, dept_current_activity: false },
        ];
      }
      return [{ id: 'D1', name: 'бр. Первая' }];
    });
    await buildUnified1CBuffer({
      ...period,
      memberByEmp: new Map([[1, 'D1'], [2, 'D1'], [3, 'D1']]),
      exemptEmployeeIds: new Set([9]),
    });
    expect(h.fetchEmps.mock.calls[0][6]).toEqual({
      excludeZeroActivity: true,
      exemptEmployeeIds: new Set([9, 2]),
      fillPlannedDismissal: true,
      excludePlannedDismissal: true,
    });
  });

  it('вкладка «Уволенные» (fired_in_month): назначенных на увольнение не исключает', async () => {
    h.pgQuery.mockResolvedValue([{ id: 'D1', name: 'бр. Первая' }]);
    await buildUnified1CBuffer({
      ...period,
      memberByEmp: new Map([[1, 'D1']]),
      exemptEmployeeIds: new Set(),
      rosterMode: 'fired_in_month',
    });
    expect(h.fetchEmps.mock.calls[0][6]).toMatchObject({
      rosterMode: 'fired_in_month',
      fillPlannedDismissal: true,
      excludePlannedDismissal: false,
    });
  });

  it('сотрудники без отдела попадают в бакет «Без названия», null в SQL не уходит', async () => {
    h.pgQuery.mockResolvedValue([{ id: 'D1', name: 'бр. Первая' }]);
    await buildUnified1CBuffer({
      ...period,
      memberByEmp: new Map([[1, 'D1'], [2, null]]),
      exemptEmployeeIds: new Set(),
    });

    expect(h.pgQuery.mock.calls[0][1]).toEqual([['D1']]);
    expect(h.slice.mock.calls[1].slice(1)).toEqual([[2], 'Без названия', null, undefined]);
  });

  it('отдел отсутствует в org_departments → «Без названия»', async () => {
    h.pgQuery.mockResolvedValue([]);
    await buildUnified1CBuffer({
      ...period,
      memberByEmp: new Map([[1, 'D-ghost']]),
      exemptEmployeeIds: new Set(),
    });

    expect(h.slice.mock.calls[0].slice(1)).toEqual([[1], 'Без названия', 'D-ghost', undefined]);
  });

  it('mon/year выводятся из month, а не приходят снаружи', async () => {
    await buildUnified1CBuffer({
      month: '2026-02',
      rangeArg: { startDate: '2026-02-01', endDate: '2026-02-28' },
      memberByEmp: new Map([[1, 'D1']]),
      exemptEmployeeIds: new Set(),
      scopeDeptIds: ['D1'],
      personOriginEmployeeIds: new Set(),
    });

    expect(h.buildWorkbook).toHaveBeenCalledWith(2, 2026, expect.any(Array));
  });

  it('перевод внутри периода: срез получает окно дней отдела из набора выгрузки', async () => {
    h.pgQuery.mockResolvedValue([{ id: 'A', name: 'бр.А' }]);
    h.segments.mockResolvedValue(new Map([[5, [
      { deptId: 'A', from: null, toExclusive: '2026-07-15' },
      { deptId: 'B', from: '2026-07-15', toExclusive: null },
    ]]]));
    await buildUnified1CBuffer({
      ...period,
      memberByEmp: new Map([[5, 'A']]),
      exemptEmployeeIds: new Set(),
      scopeDeptIds: ['A'],
    });

    expect(h.slice).toHaveBeenCalledTimes(1);
    expect(h.slice.mock.calls[0].slice(1)).toEqual([
      [5], 'бр.А', 'A', new Map([[5, [{ from: null, toExclusive: '2026-07-15' }]]]),
    ]);
  });

  it('повторная сборка при тех же данных даёт те же срезы', async () => {
    h.segments.mockResolvedValue(new Map([[5, [
      { deptId: 'A', from: null, toExclusive: '2026-07-15' },
      { deptId: 'B', from: '2026-07-15', toExclusive: null },
    ]]]));
    const params = {
      ...period,
      memberByEmp: new Map<number, string | null>([[5, 'A'], [6, 'B']]),
      exemptEmployeeIds: new Set<number>(),
      scopeDeptIds: ['A', 'B'],
    };
    await buildUnified1CBuffer(params);
    const first = h.slice.mock.calls.map(call => call.slice(1));
    h.slice.mockClear();
    await buildUnified1CBuffer(params);
    expect(h.slice.mock.calls.map(call => call.slice(1))).toEqual(first);
  });
});

describe('buildUnified1CExport — составы для журнала выгрузок', () => {
  const base = {
    month: '2026-07',
    rangeArg: { startDate: '2026-07-01', endDate: '2026-07-31' } as const,
    exemptEmployeeIds: new Set<number>(),
    personOriginEmployeeIds: new Set<number>(),
  };

  it('отдаёт строки файла, разложенных по отделам и сотрудников данных; trace уходит в bulk-загрузку', async () => {
    const rows = [{ oneCRow: { employeeId: 1 } }];
    h.buildWorkbook.mockResolvedValue({ workbook: {}, rows });
    // 7 переведён целиком в отдел вне выгрузки — ни в один срез не попадает.
    h.segments.mockResolvedValue(new Map([[7, [{ deptId: 'X', from: null, toExclusive: null }]]]));
    const trace = { ineligibleIds: [], zeroActivityIds: [] };

    const result = await buildUnified1CExport({
      ...base,
      memberByEmp: new Map([[1, 'D1'], [2, 'D1'], [7, 'D1']]),
      scopeDeptIds: ['D1'],
    }, trace);

    expect(result.rows).toBe(rows);
    expect(result.buffer).toEqual(Buffer.from('xlsx'));
    expect([...result.bucketedEmployeeIds].sort()).toEqual([1, 2]);
    expect([...result.dataEmployeeIds].sort()).toEqual([1, 2]);
    expect(h.fetchEmps.mock.calls[0][6].trace).toBe(trace);
  });
});

describe('groupEmployeesByDepartment', () => {
  const ABA = [
    { deptId: 'A', from: null, toExclusive: '2026-07-10' },
    { deptId: 'B', from: '2026-07-10', toExclusive: '2026-07-20' },
    { deptId: 'A', from: '2026-07-20', toExclusive: null },
  ];

  const allDaysOf = (buckets: ReturnType<typeof groupEmployeesByDepartment>, empId: number): string[] => {
    const days: string[] = [];
    for (let d = 1; d <= 31; d++) {
      const iso = `2026-07-${String(d).padStart(2, '0')}`;
      for (const bucket of buckets) {
        if (!bucket.employeeIds.includes(empId)) continue;
        const windows = bucket.windows.get(empId);
        const inside = !windows || windows.some(w => (w.from == null || iso >= w.from) && (w.toExclusive == null || iso < w.toExclusive));
        if (inside) days.push(`${bucket.deptId}:${iso}`);
      }
    }
    return days;
  };

  it('без перевода — отдел из memberByEmp, без окон', () => {
    const buckets = groupEmployeesByDepartment(new Map([[1, 'A']]), new Map(), ['A'], new Set());
    expect(buckets).toEqual([{ deptId: 'A', employeeIds: [1], windows: new Map() }]);
  });

  it('A→B→A при scope {A}: одна запись в A с двумя интервалами, дни B не попадают', () => {
    const buckets = groupEmployeesByDepartment(new Map([[1, 'A']]), new Map([[1, ABA]]), ['A'], new Set());
    expect(buckets).toHaveLength(1);
    expect(buckets[0].deptId).toBe('A');
    expect(buckets[0].employeeIds).toEqual([1]);
    expect(buckets[0].windows.get(1)).toEqual([
      { from: null, toExclusive: '2026-07-10' },
      { from: '2026-07-20', toExclusive: null },
    ]);
  });

  it('scope {B}: только дни B', () => {
    const buckets = groupEmployeesByDepartment(new Map([[1, 'B']]), new Map([[1, ABA]]), ['B'], new Set());
    expect(buckets.map(b => b.deptId)).toEqual(['B']);
    expect(buckets[0].windows.get(1)).toEqual([{ from: '2026-07-10', toExclusive: '2026-07-20' }]);
  });

  it('A + B = A∪B: каждый день ровно в одном отделе, без потерь и задвоений', () => {
    const only = (scope: string[]) => allDaysOf(
      groupEmployeesByDepartment(new Map([[1, scope[0]]]), new Map([[1, ABA]]), scope, new Set()), 1,
    );
    const union = only(['A', 'B']);
    expect(union).toHaveLength(31);
    expect([...only(['A']), ...only(['B'])].sort()).toEqual([...union].sort());
  });

  it('«по человеку»: все сегменты остаются, каждый в своём отделе, вне зависимости от scope', () => {
    const buckets = groupEmployeesByDepartment(new Map([[1, 'A']]), new Map([[1, ABA]]), [], new Set([1]));
    expect(buckets.map(b => b.deptId)).toEqual(['A', 'B']);
    expect(allDaysOf(buckets, 1)).toHaveLength(31);
  });

  it('членство без сегментов в scope — сотрудник в файл не попадает', () => {
    const buckets = groupEmployeesByDepartment(new Map([[1, 'A']]), new Map([[1, ABA]]), ['C'], new Set());
    expect(buckets).toEqual([]);
  });

  it('сегмент без отдела у «по человеку» → бакет null («Без названия»)', () => {
    const buckets = groupEmployeesByDepartment(
      new Map([[1, 'A']]),
      new Map([[1, [{ deptId: null, from: null, toExclusive: '2026-07-05' }, { deptId: 'A', from: '2026-07-05', toExclusive: null }]]]),
      [],
      new Set([1]),
    );
    expect(buckets.map(b => b.deptId)).toEqual([null, 'A']);
  });

  describe('промежуток в архиве «Уволенные» (сегменты — настоящий buildTransferSegments)', () => {
    const START = '2026-07-01';
    const END = '2026-07-31';
    const ARCHIVE = 'archive';
    const assignment = (id: number, dept: string, from: string, to: string | null) => ({
      id, employee_id: 1, org_department_id: dept, effective_from: from, effective_to: to,
    });

    it('A → архив → A при scope {A}: окон нет, все 31 день в A (случай Садиева)', () => {
      const segments = buildTransferSegments([
        assignment(1, 'A', '2026-04-20', '2026-07-09'),
        assignment(2, ARCHIVE, '2026-07-10', '2026-07-10'),
        assignment(3, ARCHIVE, '2026-07-11', '2026-07-11'),
        assignment(4, 'A', '2026-07-12', null),
      ], START, END, ARCHIVE);
      const buckets = groupEmployeesByDepartment(new Map([[1, 'A']]), segments, ['A'], new Set());
      expect(buckets).toEqual([{ deptId: 'A', employeeIds: [1], windows: new Map() }]);
      expect(allDaysOf(buckets, 1)).toHaveLength(31);
    });

    it('A → архив → B: {A} + {B} покрывают каждый день ровно один раз, бакета «Уволенные» нет', () => {
      const segments = buildTransferSegments([
        assignment(1, 'A', '2026-01-01', '2026-07-09'),
        assignment(2, ARCHIVE, '2026-07-10', '2026-07-14'),
        assignment(3, 'B', '2026-07-15', null),
      ], START, END, ARCHIVE);
      const only = (scope: string[]) => groupEmployeesByDepartment(new Map([[1, scope[0]]]), segments, scope, new Set());

      const inB = only(['B']);
      expect(inB.map(b => b.deptId)).toEqual(['B']);
      expect(inB[0].windows.get(1)).toEqual([{ from: '2026-07-15', toExclusive: null }]);

      const days = [...allDaysOf(only(['A']), 1), ...allDaysOf(inB, 1)];
      expect(days).toHaveLength(31);
      expect(days.filter(d => d.startsWith('A:'))).toHaveLength(14);
      expect(days.some(d => d.startsWith(`${ARCHIVE}:`))).toBe(false);
    });
  });
});

describe('buildPortalUnified1CBuffer — «Экспорт» табеля', () => {
  const base = {
    month: '2026-11',
    rangeArg: { startDate: '2026-11-01', endDate: '2026-11-30' } as const,
    scopeDeptIds: ['D1'],
    personOriginEmployeeIds: new Set<number>(),
    exemptEmployeeIds: new Set([9]),
  };

  it('уволенные в периоде — нижним блоком, назначенные — в верхнем; один bulk-прогон «как экран»', async () => {
    h.classify.mockResolvedValue({ firedInPeriod: new Set([3]), plannedInMonth: new Set([2]) });
    await buildPortalUnified1CBuffer({ ...base, memberByEmp: new Map([[1, 'D1'], [2, 'D1'], [3, 'D1']]) });

    expect(h.classify).toHaveBeenCalledWith([1, 2, 3], '2026-11-01', '2026-11-30');
    expect(h.fetchEmps).toHaveBeenCalledTimes(1);
    expect(h.fetchEmps.mock.calls[0][1]).toEqual([1, 2, 3]);
    expect(h.fetchEmps.mock.calls[0][6]).toEqual({
      excludeZeroActivity: true,
      exemptEmployeeIds: new Set([9, 3, 2]),
      rosterMode: 'portal',
      fillPlannedDismissal: false,
      excludePlannedDismissal: false,
    });

    expect(h.buildRows).toHaveBeenCalledTimes(2);
    expect(h.buildRows.mock.calls[0][0].map((d: { ids: number[] }) => d.ids)).toEqual([[1, 2]]);
    expect(h.buildRows.mock.calls[0][3]).toEqual({ ensureRowEmployeeIds: new Set([2]) });
    expect(h.buildRows.mock.calls[1][0].map((d: { ids: number[] }) => d.ids)).toEqual([[3]]);
    expect(h.buildRows.mock.calls[1][3]).toEqual({ ensureRowEmployeeIds: new Set([3]) });
    expect(h.fromTemplate).toHaveBeenCalledWith('Табель 1С', [{ rowOf: [1, 2] }], [{ rowOf: [3] }]);
    // HR-сборщик этим путём не вызывается.
    expect(h.buildWorkbook).not.toHaveBeenCalled();
  });

  it('уволенных в периоде нет — нижнего блока нет', async () => {
    await buildPortalUnified1CBuffer({ ...base, memberByEmp: new Map([[1, 'D1']]) });

    expect(h.buildRows).toHaveBeenCalledTimes(1);
    expect(h.fromTemplate).toHaveBeenCalledWith('Табель 1С', [{ rowOf: [1] }], []);
  });

  it('уволены все — файл из одного нижнего блока', async () => {
    h.classify.mockResolvedValue({ firedInPeriod: new Set([1, 2]), plannedInMonth: new Set() });
    await buildPortalUnified1CBuffer({ ...base, memberByEmp: new Map([[1, 'D1'], [2, 'D1']]) });

    expect(h.buildRows).toHaveBeenCalledTimes(1);
    expect(h.buildRows.mock.calls[0][3]).toEqual({ ensureRowEmployeeIds: new Set([1, 2]) });
    expect(h.fromTemplate).toHaveBeenCalledWith('Табель 1С', [], [{ rowOf: [1, 2] }]);
  });

  it('прямые подчинённые по прежним правилам: назначенный на увольнение убирается, уволенный не уходит вниз', async () => {
    h.classify.mockResolvedValue({ firedInPeriod: new Set([43]), plannedInMonth: new Set([42]) });
    await buildPortalUnified1CBuffer({
      ...base,
      memberByEmp: new Map([[1, 'D1'], [42, 'D2'], [43, 'D2']]),
      personOriginEmployeeIds: new Set([42, 43]),
      legacyEmployeeIds: new Set([42, 43]),
    });

    expect(h.fetchEmps.mock.calls[0][1]).toEqual([1, 43]);
    expect(h.fetchEmps.mock.calls[0][6].exemptEmployeeIds).toEqual(new Set([9]));
    expect(h.buildRows).toHaveBeenCalledTimes(1);
    expect(h.fromTemplate.mock.calls[0][2]).toEqual([]);
  });

  it('перевод внутри периода: окна дней отдела доходят до срезов обоих блоков', async () => {
    h.classify.mockResolvedValue({ firedInPeriod: new Set([3]), plannedInMonth: new Set() });
    h.segments.mockResolvedValue(new Map([
      [3, [
        { deptId: 'D1', from: null, toExclusive: '2026-11-10' },
        { deptId: 'D2', from: '2026-11-10', toExclusive: null },
      ]],
    ]));
    await buildPortalUnified1CBuffer({ ...base, memberByEmp: new Map([[1, 'D1'], [3, 'D1']]) });

    const bottomSlice = h.slice.mock.calls.find(call => (call[1] as number[]).includes(3));
    expect(bottomSlice?.[1]).toEqual([3]);
    expect(bottomSlice?.[3]).toBe('D1');
    expect(bottomSlice?.[4]).toEqual(new Map([[3, [{ from: null, toExclusive: '2026-11-10' }]]]));
  });
});
