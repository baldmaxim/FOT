import { beforeEach, describe, expect, it, vi } from 'vitest';
import type ExcelJS from 'exceljs';
import { buildUnified1CRows, buildUnified1CWorkbook } from './timesheet-1c-unified.service.js';
import { classifyDepartmentCandidates, serializeUnifiedRowsForLog } from './timesheet-1c-export-log.service.js';
import type { IResolvedSchedule } from '../types/index.js';
import type { IDepartmentTimesheetData } from './timesheet-export.service.js';

// Мокаем postgres: buildUnified1CWorkbook читает адреса объектов и список отделов
// в режиме «текущая деятельность» из БД. vi.hoisted — чтобы mock-фабрика видела queryMock.
const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
// listEffectiveDepartmentManagers проверяет can_edit роли на /timesheet.
vi.mock('./access-control.service.js', () => ({ hasPageEdit: vi.fn(async () => true) }));

// Режимы резолвятся по парам «сотрудник + отдел строки» (unnest): моки задают строки по
// сотруднику, а сюда они приходят размноженными на каждую запрошенную пару.
vi.mock('../config/postgres.js', () => ({
  query: async (sql: string, params?: unknown[]) => {
    const rows = await queryMock(sql, params);
    if (!sql.includes('unnest($1::int[], $2::uuid[])') || !Array.isArray(rows)) return rows;
    const [empIds, deptIds] = params as [number[], Array<string | null>];
    return empIds.flatMap((empId, index) => rows
      .filter((row: { employee_id: number }) => Number(row.employee_id) === empId)
      .map((row: Record<string, unknown>) => ({ ...row, pair_dept_id: deptIds[index] })));
  },
}));

const ONE_C_DATA_START_ROW = 4;
const COL_FIO = 2;
const COL_DAY1 = 3;
const COL_TOTAL = 34;
const COL_DAYS = 35;
const COL_ADDRESS = 37;
const COL_MANAGER = 38;
const COL_POSITION = 39;

// Строка resolveExportModes (timesheet-export-mode.service). Личный режим + legacy-признак
// по назначениям объектов отдела. Все запросы режимов узнаются по подстроке timesheet_export_mode
// и должны проверяться в моках ПЕРВЫМИ: этот SQL содержит и skud_objects, и назначения отдела.
const modeRow = (
  employee_id: number,
  over: Partial<{
    emp_mode: string | null;
    emp_object_id: string | null;
    emp_window_pin: boolean;
    dept_current_activity: boolean;
  }> = {},
): Record<string, unknown> => ({
  employee_id,
  emp_mode: null,
  emp_object_id: null,
  dept_current_activity: false,
  ...over,
});

const isModeQuery = (sql: string): boolean => sql.includes('timesheet_export_mode');

const makeSchedule = (): IResolvedSchedule => ({
  schedule_id: 'sched-1',
  schedule_type: 'office',
  work_start: '09:00:00',
  work_end: '18:00:00',
  work_hours: 8,
  work_days: [1, 2, 3, 4, 5],
  office_days: null,
  late_threshold_minutes: 0,
  day_overrides: null,
  lunch_minutes: 0,
  respects_holidays: true,
  pattern_type: 'custom',
  expected_saturdays_per_month: 0,
  expected_sundays_per_month: 0,
  full_day_threshold_minutes: null,
  weekend_full_day_threshold_minutes: null,
  cycle_length: null,
  cycle_days: null,
  anchor_date: null,
  assignment_anchor_date: null,
  source: 'default',
});

const makeDept = (
  departmentName: string,
  departmentId: string,
  employee: { id: number; full_name: string; org_department_id: string },
  dayHours: number,
  objects: Array<{ object_key: string; object_id: string; object_name: string; hours: number }>,
): IDepartmentTimesheetData => {
  const schedule = makeSchedule();
  return {
    departmentName,
    departmentId,
    isBrigade: false,
    employees: [{
      id: employee.id,
      full_name: employee.full_name,
      position_id: null,
      org_department_id: employee.org_department_id,
      sigur_employee_id: null,
    }],
    schedulesMap: new Map([[employee.id, schedule]]),
    dailySchedulesMap: new Map([[employee.id, new Map([['2026-04-01', schedule]])]]),
    calendarMonth: null,
    entries: [],
    dataMap: new Map([[employee.id, new Map([['2026-04-01', { status: 'work', hours: dayHours, corrected: false }]])]]),
    objectEntries: objects.map(o => ({
      adjustment_id: null,
      employee_id: employee.id,
      work_date: '2026-04-01',
      object_key: o.object_key,
      object_id: o.object_id,
      object_name: o.object_name,
      hours_worked: o.hours,
      display_hours_worked: o.hours,
      base_hours_worked: o.hours,
      is_correction: false,
    })),
    skudMap: new Map(),
    posMap: new Map(),
    year: 2026,
    mon: 4,
    daysInMonth: 30,
    exportHalf: 'FULL',
    exportDays: [1],
    showActualHours: false,
  };
};

describe('buildUnified1CWorkbook — режим «текущая деятельность»', () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryMock.mockImplementation((sql: string) => {
      // Режимы: сотрудник 1 — без признаков (skud), сотрудник 2 — legacy-ТД от отдела.
      if (isModeQuery(sql)) {
        return Promise.resolve([
          modeRow(1),
          modeRow(2, { dept_current_activity: true }),
        ]);
      }
      // Карта адресов объектов для обычной разбивки (fetchObjectAddressMap).
      if (sql.includes('FROM skud_objects')) {
        return Promise.resolve([
          { id: 'obj-a', alt_name: null, name: 'ЖК Сад 69' },
          { id: 'obj-b', alt_name: null, name: 'Склад 7' },
          { id: 'obj-c', alt_name: null, name: 'Башня A' },
        ]);
      }
      return Promise.resolve([]);
    });
  });

  it('помеченный отдел: одна строка на сотрудника, адрес «Текущая деятельность», без разбивки по объектам', async () => {
    const deptNormal = makeDept('Обычный', 'dept-norm',
      { id: 1, full_name: 'Иван Иванов', org_department_id: 'dept-norm' },
      5, [{ object_key: 'obj-a', object_id: 'obj-a', object_name: 'ЖК Сад 69', hours: 5 }]);
    // Пётр ездил на два объекта (8+7), но дневной итог = 8ч (dataMap).
    const deptCurrent = makeDept('Текущий', 'dept-cur',
      { id: 2, full_name: 'Петр Петров', org_department_id: 'dept-cur' },
      8, [
        { object_key: 'obj-b', object_id: 'obj-b', object_name: 'Склад 7', hours: 8 },
        { object_key: 'obj-c', object_id: 'obj-c', object_name: 'Башня A', hours: 7 },
      ]);

    const wb = await buildUnified1CWorkbook(4, 2026, [deptNormal, deptCurrent]);
    const ws = wb.getWorksheet(1)!;

    const dataRows: Array<{ fio: string; address: string; total: unknown; day1: unknown }> = [];
    for (let r = ONE_C_DATA_START_ROW; r <= ws.rowCount; r++) {
      const fio = ws.getCell(r, COL_FIO).value;
      if (typeof fio !== 'string' || !fio.trim()) continue;
      dataRows.push({
        fio,
        address: String(ws.getCell(r, COL_ADDRESS).value ?? ''),
        total: ws.getCell(r, COL_TOTAL).value,
        day1: ws.getCell(r, COL_DAY1).value,
      });
    }

    const petrRows = dataRows.filter(r => r.fio === 'Петр Петров');
    expect(petrRows).toHaveLength(1);
    expect(petrRows[0].address).toBe('Текущая деятельность');
    expect(petrRows[0].day1).toBe(8);
    expect(petrRows[0].total).toBe(8);

    // У Петра нет строк с адресами объектов.
    expect(dataRows.some(r => r.address === 'Склад 7')).toBe(false);
    expect(dataRows.some(r => r.address === 'Башня A')).toBe(false);

    // Обычный отдел не затронут — разбивка по объекту сохранена.
    const ivanRows = dataRows.filter(r => r.fio === 'Иван Иванов');
    expect(ivanRows).toHaveLength(1);
    expect(ivanRows[0].address).toBe('ЖК Сад 69');
    expect(ivanRows[0].day1).toBe(5);
  });

  // Миграция 253: персональные назначения объектов из резолвинга убраны. Тем, кто резолвился
  // через них, миграция записала явный режим — этот тест проверяет его эквивалентность.
  it('явный skud перекрывает «текущую деятельность» отдела → разбивка по объекту', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (isModeQuery(sql)) {
        return Promise.resolve([
          modeRow(2, { emp_mode: 'skud', dept_current_activity: true }),
        ]);
      }
      if (sql.includes('FROM skud_objects')) {
        return Promise.resolve([{ id: 'obj-b', alt_name: null, name: 'Склад 7' }]);
      }
      return Promise.resolve([]);
    });

    const deptCurrent = makeDept('Текущий', 'dept-cur',
      { id: 2, full_name: 'Петр Петров', org_department_id: 'dept-cur' },
      8, [{ object_key: 'obj-b', object_id: 'obj-b', object_name: 'Склад 7', hours: 8 }]);

    const wb = await buildUnified1CWorkbook(4, 2026, [deptCurrent]);
    const ws = wb.getWorksheet(1)!;
    const addresses: string[] = [];
    for (let r = ONE_C_DATA_START_ROW; r <= ws.rowCount; r++) {
      const fio = ws.getCell(r, COL_FIO).value;
      if (typeof fio !== 'string' || !fio.trim()) continue;
      addresses.push(String(ws.getCell(r, COL_ADDRESS).value ?? ''));
    }
    expect(addresses).toContain('Склад 7');
    expect(addresses).not.toContain('Текущая деятельность');
  });

  // Обратная сторона той же правки: без явного режима решают ТОЛЬКО объекты отдела,
  // даже если у человека есть персональные назначения (они в запрос уже не попадают).
  it('без явного режима «текущая деятельность» отдела применяется → одна строка ТД', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (isModeQuery(sql)) {
        return Promise.resolve([modeRow(2, { dept_current_activity: true })]);
      }
      if (sql.includes('FROM skud_objects')) {
        return Promise.resolve([{ id: 'obj-b', alt_name: null, name: 'Склад 7' }]);
      }
      return Promise.resolve([]);
    });

    const deptCurrent = makeDept('Текущий', 'dept-cur',
      { id: 2, full_name: 'Петр Петров', org_department_id: 'dept-cur' },
      8, [{ object_key: 'obj-b', object_id: 'obj-b', object_name: 'Склад 7', hours: 8 }]);

    const ws2 = (await buildUnified1CWorkbook(4, 2026, [deptCurrent])).getWorksheet(1)!;
    const addrs: string[] = [];
    for (let r = ONE_C_DATA_START_ROW; r <= ws2.rowCount; r++) {
      const fio = ws2.getCell(r, COL_FIO).value;
      if (typeof fio !== 'string' || !fio.trim()) continue;
      addrs.push(String(ws2.getCell(r, COL_ADDRESS).value ?? ''));
    }
    expect(addrs).toEqual(['Текущая деятельность']);
  });

  it('столбец «Руководитель»: прямой → иначе нач. отдела/участка; «тест» отбрасываем; несколько через запятую', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (isModeQuery(sql)) return Promise.resolve([]);
      // Назначенный ответственный (employee_direct_reports): только у Ивана.
      if (sql.includes('FROM employee_direct_reports')) {
        return Promise.resolve([
          { subordinate_employee_id: 1, manager_employee_id: 100, manager_full_name: 'Сидоров Сидор' },
        ]);
      }
      // Начальники отделов/участков с full-доступом. role_code/is_admin приходят
      // из JOIN'а с ролью: listEffectiveDepartmentManagers отбрасывает тех, у кого
      // нет права edit на /timesheet.
      if (sql.includes('FROM employee_department_access')) {
        return Promise.resolve([
          { employee_id: 200, department_id: 'dept-brig', role_code: 'manager', is_admin: false }, // реальный нач. участка
          { employee_id: 201, department_id: 'dept-brig', role_code: 'manager', is_admin: false }, // тестовый — игнорируем
          { employee_id: 300, department_id: 'dept-two', role_code: 'manager', is_admin: false },
          { employee_id: 301, department_id: 'dept-two', role_code: 'manager', is_admin: false },
        ]);
      }
      // Раскрытие ФИО руководителей по id.
      if (sql.includes('SELECT id, full_name FROM employees')) {
        return Promise.resolve([
          { id: 100, full_name: 'Сидоров Сидор' },
          { id: 200, full_name: 'Реальный Начальник' },
          { id: 201, full_name: 'Тест Нач уч' },
          { id: 300, full_name: 'Борисов Борис' },
          { id: 301, full_name: 'Алексеев Алексей' },
        ]);
      }
      if (sql.includes('FROM skud_objects')) {
        return Promise.resolve([
          { id: 'obj-a', alt_name: null, name: 'ЖК Сад 69' },
          { id: 'obj-b', alt_name: null, name: 'Склад 7' },
          { id: 'obj-c', alt_name: null, name: 'Башня A' },
        ]);
      }
      return Promise.resolve([]);
    });

    const deptNorm = makeDept('Обычный', 'dept-norm',
      { id: 1, full_name: 'Иван Иванов', org_department_id: 'dept-norm' },
      5, [{ object_key: 'obj-a', object_id: 'obj-a', object_name: 'ЖК Сад 69', hours: 5 }]);
    const deptBrig = makeDept('бр.Тест', 'dept-brig',
      { id: 2, full_name: 'Петр Петров', org_department_id: 'dept-brig' },
      5, [{ object_key: 'obj-b', object_id: 'obj-b', object_name: 'Склад 7', hours: 5 }]);
    const deptTwo = makeDept('Двойной', 'dept-two',
      { id: 3, full_name: 'Семен Семенов', org_department_id: 'dept-two' },
      5, [{ object_key: 'obj-c', object_id: 'obj-c', object_name: 'Башня A', hours: 5 }]);

    const wb = await buildUnified1CWorkbook(4, 2026, [deptNorm, deptBrig, deptTwo]);
    const ws = wb.getWorksheet(1)!;

    const managerByFio = new Map<string, string>();
    for (let r = ONE_C_DATA_START_ROW; r <= ws.rowCount; r++) {
      const fio = ws.getCell(r, COL_FIO).value;
      if (typeof fio !== 'string' || !fio.trim()) continue;
      managerByFio.set(fio, String(ws.getCell(r, COL_MANAGER).value ?? ''));
    }

    // У отдела нет назначенного руководителя → остаётся прямой («Человек»).
    expect(managerByFio.get('Иван Иванов')).toBe('Сидоров Сидор');
    // Бригада: тестовый начальник отброшен, остаётся реальный.
    expect(managerByFio.get('Петр Петров')).toBe('Реальный Начальник');
    // Двое настоящих руководителей — через запятую, отсортированы по ФИО.
    expect(managerByFio.get('Семен Семенов')).toBe('Алексеев Алексей, Борисов Борис');
  });
});

describe('buildUnified1CWorkbook — явные режимы табелирования (миграция 249)', () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  const mockModes = (rows: Array<Record<string, unknown>>, objects: Array<{ id: string; alt_name: string | null; name: string }>): void => {
    queryMock.mockImplementation((sql: string) => {
      if (isModeQuery(sql)) return Promise.resolve(rows);
      if (sql.includes('FROM skud_objects')) return Promise.resolve(objects);
      return Promise.resolve([]);
    });
  };

  const readRows = (ws: ExcelJS.Worksheet): Array<{ fio: string; address: string; total: unknown }> => {
    const out: Array<{ fio: string; address: string; total: unknown }> = [];
    for (let r = ONE_C_DATA_START_ROW; r <= ws.rowCount; r++) {
      const fio = ws.getCell(r, COL_FIO).value;
      if (typeof fio !== 'string' || !fio.trim()) continue;
      out.push({
        fio,
        address: String(ws.getCell(r, COL_ADDRESS).value ?? ''),
        total: ws.getCell(r, COL_TOTAL).value,
      });
    }
    return out;
  };

  // Пётр ездил на два объекта: 8ч на «Склад 7» и 7ч на «Башня A», дневной итог 8ч.
  const twoObjectDept = (): IDepartmentTimesheetData => makeDept('Отдел', 'dept-1',
    { id: 2, full_name: 'Петр Петров', org_department_id: 'dept-1' },
    8, [
      { object_key: 'obj-b', object_id: 'obj-b', object_name: 'Склад 7', hours: 8 },
      { object_key: 'obj-c', object_id: 'obj-c', object_name: 'Башня A', hours: 7 },
    ]);

  const OBJECTS = [
    { id: 'obj-b', alt_name: null, name: 'Склад 7' },
    { id: 'obj-c', alt_name: null, name: 'Башня A' },
    { id: 'obj-pin', alt_name: 'Автозаводская ул., вл. 23/2, ЖК «ЗИЛАРТ»', name: 'ЖК Зил 18,19,27' },
  ];

  it('режим object: одна строка с адресом закреплённого объекта, без разбивки по проходам', async () => {
    mockModes([modeRow(2, { emp_mode: 'object', emp_object_id: 'obj-pin' })], OBJECTS);

    const rows = readRows((await buildUnified1CWorkbook(4, 2026, [twoObjectDept()])).getWorksheet(1)!);
    expect(rows).toHaveLength(1);
    // В файл уходит alt_name («Адрес объекта»), а не короткое имя из справочника.
    expect(rows[0].address).toBe('Автозаводская ул., вл. 23/2, ЖК «ЗИЛАРТ»');
    expect(rows[0].total).toBe(8);
    expect(rows.some(r => r.address === 'Склад 7')).toBe(false);
  });

  it('назначенный в окне без часов и букв — строка с адресом объекта; не назначенный — нет', async () => {
    // Нулевой рабочий день: ни часов, ни буквы — без назначения такая строка пустая.
    const empty = (id: number, name: string): IDepartmentTimesheetData => makeDept('Отдел', 'dept-1',
      { id, full_name: name, org_department_id: 'dept-1' }, 0, []);
    mockModes([
      modeRow(2, { emp_mode: 'object', emp_object_id: 'obj-pin', emp_window_pin: true }),
      modeRow(3, { emp_mode: 'object', emp_object_id: 'obj-pin' }),
    ], OBJECTS);

    const rows = readRows((await buildUnified1CWorkbook(4, 2026, [empty(2, 'Петр Петров'), empty(3, 'Иван Иванов')])).getWorksheet(1)!);
    expect(rows).toEqual([{ fio: 'Петр Петров', address: 'Автозаводская ул., вл. 23/2, ЖК «ЗИЛАРТ»', total: null }]);
  });

  it('режим object: закреплённый объект без единого прохода всё равно получает адрес', async () => {
    // objectEntries пусты — обычная разбивка не дала бы ни одной строки с адресом.
    const dept = makeDept('Отдел', 'dept-1',
      { id: 2, full_name: 'Петр Петров', org_department_id: 'dept-1' }, 8, []);
    mockModes([modeRow(2, { emp_mode: 'object', emp_object_id: 'obj-pin' })], OBJECTS);

    const rows = readRows((await buildUnified1CWorkbook(4, 2026, [dept])).getWorksheet(1)!);
    expect(rows).toHaveLength(1);
    expect(rows[0].address).toBe('Автозаводская ул., вл. 23/2, ЖК «ЗИЛАРТ»');
  });

  it('выгрузка по объектам: закреплённый за запрошенным объектом → одна строка с его адресом', async () => {
    mockModes([modeRow(2, { emp_mode: 'object', emp_object_id: 'obj-pin' })], OBJECTS);

    const rows = readRows((await buildUnified1CWorkbook(4, 2026, [twoObjectDept()], {
      pinnedObjectIds: new Set(['obj-pin']),
    })).getWorksheet(1)!);
    expect(rows).toHaveLength(1);
    expect(rows[0].address).toBe('Автозаводская ул., вл. 23/2, ЖК «ЗИЛАРТ»');
  });

  it('выгрузка по объектам: закреплённый за другим объектом исключается вместе с его проходами', async () => {
    mockModes([modeRow(2, { emp_mode: 'object', emp_object_id: 'obj-pin' })], OBJECTS);

    const rows = readRows((await buildUnified1CWorkbook(4, 2026, [twoObjectDept()], {
      pinnedObjectIds: new Set(['obj-b']),
    })).getWorksheet(1)!);
    expect(rows).toHaveLength(0);
  });

  it('выгрузка по объектам: «текущая деятельность» исключается', async () => {
    mockModes([modeRow(2, { emp_mode: 'current_activity' })], OBJECTS);

    const rows = readRows((await buildUnified1CWorkbook(4, 2026, [twoObjectDept()], {
      pinnedObjectIds: new Set(['obj-b', 'obj-c']),
    })).getWorksheet(1)!);
    expect(rows).toHaveLength(0);
  });

  it('явный skud перекрывает legacy-ТД отдела → разбивка по объектам', async () => {
    mockModes([modeRow(2, { emp_mode: 'skud', dept_current_activity: true })], OBJECTS);

    const rows = readRows((await buildUnified1CWorkbook(4, 2026, [twoObjectDept()])).getWorksheet(1)!);
    expect(rows.map(r => r.address).sort()).toEqual(['Башня A', 'Склад 7']);
    expect(rows.some(r => r.address === 'Текущая деятельность')).toBe(false);
  });

  it('явный current_activity перекрывает разбивку по объектам', async () => {
    mockModes(
      [modeRow(2, { emp_mode: 'current_activity', dept_current_activity: false })],
      OBJECTS,
    );

    const rows = readRows((await buildUnified1CWorkbook(4, 2026, [twoObjectDept()])).getWorksheet(1)!);
    expect(rows).toHaveLength(1);
    expect(rows[0].address).toBe('Текущая деятельность');
  });

  it('сброс режима в NULL возвращает legacy-поведение (ТД отдела)', async () => {
    mockModes([modeRow(2, { emp_mode: null, dept_current_activity: true })], OBJECTS);

    const rows = readRows((await buildUnified1CWorkbook(4, 2026, [twoObjectDept()])).getWorksheet(1)!);
    expect(rows).toHaveLength(1);
    expect(rows[0].address).toBe('Текущая деятельность');
  });

  it('режим object без закреплённого объекта падает с внятной ошибкой, а не подменяется на skud', async () => {
    // Инвариант БД такого не допускает; проверяем, что повреждённые данные не проходят молча.
    mockModes([modeRow(2, { emp_mode: 'object', emp_object_id: null })], OBJECTS);

    await expect(buildUnified1CWorkbook(4, 2026, [twoObjectDept()]))
      .rejects.toThrow(/без закреплённого объекта/);
  });
});

describe('buildUnified1CWorkbook — «Н» пустой клеткой, уволенные с усечением по дате увольнения', () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryMock.mockResolvedValue([]);
  });

  const COL_DEPT = 36;

  const makeDeptStatuses = (
    departmentName: string,
    departmentId: string,
    emps: Array<{
      id: number;
      full_name: string;
      employment_status?: string | null;
      // Дата (вкл.), с которой дни не считаются (для уволенных = dismissal+1).
      cutoff?: string;
      days: Array<{ date: string; status: string; hours: number }>;
      // Объектные часы (ветка buildObjectRowsForOneC).
      objects?: Array<{ date: string; object_key: string; object_id: string; object_name: string; hours: number }>;
    }>,
    exportDays: number[],
  ): IDepartmentTimesheetData => {
    const schedule = makeSchedule();
    const cutoffEntries = emps
      .filter(e => e.cutoff)
      .map(e => [e.id, e.cutoff!] as [number, string | null]);
    return {
      departmentName,
      departmentId,
      isBrigade: false,
      employees: emps.map(e => ({
        id: e.id,
        full_name: e.full_name,
        position_id: null,
        org_department_id: departmentId,
        sigur_employee_id: null,
        employment_status: e.employment_status ?? 'active',
      })),
      schedulesMap: new Map(emps.map(e => [e.id, schedule])),
      dailySchedulesMap: new Map(emps.map(e => [e.id, new Map<string, IResolvedSchedule>()])),
      calendarMonth: null,
      entries: [],
      dataMap: new Map(emps.map(e => [
        e.id,
        new Map(e.days.map(d => [d.date, { status: d.status, hours: d.hours, corrected: false }])),
      ])),
      objectEntries: emps.flatMap(e => (e.objects ?? []).map(o => ({
        adjustment_id: null,
        employee_id: e.id,
        work_date: o.date,
        object_key: o.object_key,
        object_id: o.object_id,
        object_name: o.object_name,
        hours_worked: o.hours,
        display_hours_worked: o.hours,
        base_hours_worked: o.hours,
        is_correction: false,
      }))),
      skudMap: new Map(),
      posMap: new Map(),
      year: 2026,
      mon: 4,
      daysInMonth: 30,
      exportHalf: 'FULL',
      exportDays,
      showActualHours: false,
      cutoffByEmployeeId: cutoffEntries.length > 0 ? new Map(cutoffEntries) : undefined,
    };
  };

  const collectRows = (
    ws: ExcelJS.Worksheet,
    dayCount: number,
  ): Array<{ fio: string; dept: string; days: unknown[]; total: unknown }> => {
    const result: Array<{ fio: string; dept: string; days: unknown[]; total: unknown }> = [];
    for (let r = ONE_C_DATA_START_ROW; r <= ws.rowCount; r++) {
      const fio = ws.getCell(r, COL_FIO).value;
      if (typeof fio !== 'string' || !fio.trim()) continue;
      result.push({
        fio,
        dept: String(ws.getCell(r, COL_DEPT).value ?? ''),
        days: Array.from({ length: dayCount }, (_, i) => ws.getCell(r, COL_DAY1 + i).value),
        total: ws.getCell(r, COL_TOTAL).value,
      });
    }
    return result;
  };

  it('день с «Н» → пустая клетка; остальные дни и итог сохраняются', async () => {
    const dept = makeDeptStatuses('Отдел', 'dept-1', [{
      id: 1,
      full_name: 'Иван Иванов',
      days: [
        { date: '2026-04-01', status: 'work', hours: 8 },
        { date: '2026-04-02', status: 'absent', hours: 0 },
      ],
    }], [1, 2]);

    const wb = await buildUnified1CWorkbook(4, 2026, [dept]);
    const rows = collectRows(wb.getWorksheet(1)!, 2);

    expect(rows).toHaveLength(1);
    expect(rows[0].fio).toBe('Иван Иванов');
    expect(rows[0].days[0]).toBe(8);
    expect(rows[0].days[1]).toBeNull();
    expect(rows[0].total).toBe(8);
  });

  it('сотрудник только с нулевым учебным днём не выбрасывается: «Дни» = 1 при пустом итоге часов', async () => {
    const dept = makeDeptStatuses('Отдел', 'dept-1', [{
      id: 1,
      full_name: 'Учащийся Пётр',
      // study_day в нерабочий по графику день даёт 0 часов (см. attendance.service).
      days: [{ date: '2026-04-01', status: 'study_day', hours: 0 }],
    }], [1]);

    const ws = (await buildUnified1CWorkbook(4, 2026, [dept])).getWorksheet(1)!;
    const rows = collectRows(ws, 1);

    expect(rows).toHaveLength(1);
    expect(rows[0].fio).toBe('Учащийся Пётр');
    expect(rows[0].days[0]).toBeNull();
    expect(rows[0].total).toBeNull();
    expect(ws.getCell(ONE_C_DATA_START_ROW, COL_DAYS).value).toBe(1);
  });

  it('сотрудник с одними «Н» остаётся в файле пустой строкой (ФИО/отдел без клеток и итога)', async () => {
    const dept = makeDeptStatuses('Отдел', 'dept-1', [{
      id: 1,
      full_name: 'Прогульщик Пётр',
      days: [
        { date: '2026-04-01', status: 'absent', hours: 0 },
        { date: '2026-04-02', status: 'absent', hours: 0 },
      ],
    }], [1, 2]);

    const wb = await buildUnified1CWorkbook(4, 2026, [dept]);
    const rows = collectRows(wb.getWorksheet(1)!, 2);

    expect(rows).toHaveLength(1);
    expect(rows[0].fio).toBe('Прогульщик Пётр');
    expect(rows[0].dept).toBe('Отдел');
    expect(rows[0].days[0]).toBeNull();
    expect(rows[0].days[1]).toBeNull();
    expect(rows[0].total).toBeNull();
  });

  it('уволенный ОСТАЁТСЯ (статус-ветка): дни до и в день увольнения считаются, день после — пусто', async () => {
    // Устин уволен 02.04 → cutoff 03.04: дни 01–02 в файле, 03 отсекается.
    const dept = makeDeptStatuses('Отдел', 'dept-1', [
      {
        id: 1,
        full_name: 'Активный Андрей',
        days: [{ date: '2026-04-01', status: 'work', hours: 8 }],
      },
      {
        id: 2,
        full_name: 'Уволенный Устин',
        employment_status: 'fired',
        cutoff: '2026-04-03',
        days: [
          { date: '2026-04-01', status: 'work', hours: 8 },
          { date: '2026-04-02', status: 'work', hours: 8 },
          { date: '2026-04-03', status: 'work', hours: 8 },
        ],
      },
    ], [1, 2, 3]);

    const wb = await buildUnified1CWorkbook(4, 2026, [dept]);
    const rows = collectRows(wb.getWorksheet(1)!, 3);

    const ustin = rows.find(r => r.fio === 'Уволенный Устин');
    expect(ustin).toBeDefined();
    expect(ustin!.days[0]).toBe(8);   // день до увольнения
    expect(ustin!.days[1]).toBe(8);   // день увольнения — сохраняется
    expect(ustin!.days[2]).toBeNull(); // день после cutoff — пусто
    expect(ustin!.total).toBe(16);     // итог без дня после увольнения
    // Активный сосед не затронут.
    expect(rows.some(r => r.fio === 'Активный Андрей')).toBe(true);
  });

  it('уволенный ОСТАЁТСЯ (объектная ветка): день увольнения в объектной строке, день после — отсечён', async () => {
    // Устин работал по объекту 02.04 и 03.04; cutoff 03.04 → в файл идёт только 02.04.
    const dept = makeDeptStatuses('Отдел', 'dept-1', [
      {
        id: 2,
        full_name: 'Уволенный Устин',
        employment_status: 'fired',
        cutoff: '2026-04-03',
        days: [],
        objects: [
          { date: '2026-04-02', object_key: 'obj-x', object_id: 'obj-x', object_name: 'Объект X', hours: 8 },
          { date: '2026-04-03', object_key: 'obj-x', object_id: 'obj-x', object_name: 'Объект X', hours: 8 },
        ],
      },
    ], [1, 2, 3]);

    const wb = await buildUnified1CWorkbook(4, 2026, [dept]);
    const rows = collectRows(wb.getWorksheet(1)!, 3);

    const ustin = rows.find(r => r.fio === 'Уволенный Устин');
    expect(ustin).toBeDefined();
    expect(ustin!.days[0]).toBeNull(); // 01.04 — не работал
    expect(ustin!.days[1]).toBe(8);    // 02.04 — день увольнения, объектные часы
    expect(ustin!.days[2]).toBeNull(); // 03.04 — после cutoff, отсечён
    expect(ustin!.total).toBe(8);
  });

  it('остальные статусы (Б/От) по-прежнему выводятся буквами', async () => {
    const dept = makeDeptStatuses('Отдел', 'dept-1', [{
      id: 1,
      full_name: 'Иван Иванов',
      days: [
        { date: '2026-04-01', status: 'sick', hours: 0 },
        { date: '2026-04-02', status: 'vacation', hours: 0 },
        { date: '2026-04-03', status: 'work', hours: 8 },
      ],
    }], [1, 2, 3]);

    const wb = await buildUnified1CWorkbook(4, 2026, [dept]);
    const rows = collectRows(wb.getWorksheet(1)!, 3);

    expect(rows).toHaveLength(1);
    expect(rows[0].days[0]).toBe('Б');
    expect(rows[0].days[1]).toBe('От');
    expect(rows[0].days[2]).toBe(8);
    expect(rows[0].total).toBe(8);
  });
});

describe('buildUnified1CWorkbook — строки связываются по employee_id, а не по ФИО', () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('FROM employee_department_access')) {
        return Promise.resolve([{ employee_id: 200, department_id: 'dept-x' }]);
      }
      if (sql.includes('SELECT id, full_name FROM employees')) {
        return Promise.resolve([{ id: 200, full_name: 'Реальный Начальник' }]);
      }
      if (sql.includes('FROM skud_objects')) {
        return Promise.resolve([
          { id: 'obj-a', alt_name: null, name: 'ЖК Сад 69' },
          { id: 'obj-b', alt_name: null, name: 'Склад 7' },
        ]);
      }
      return Promise.resolve([]);
    });
  });

  const makeDeptWithEmployees = (
    emps: Array<{ id: number; full_name: string; position_id: string | null; objects: string[] }>,
    posMap: Map<string, string>,
  ): IDepartmentTimesheetData => {
    const schedule = makeSchedule();
    const objectNames: Record<string, string> = { 'obj-a': 'ЖК Сад 69', 'obj-b': 'Склад 7' };
    return {
      departmentName: 'бр.Тест',
      departmentId: 'dept-x',
      isBrigade: true,
      employees: emps.map(e => ({
        id: e.id,
        full_name: e.full_name,
        position_id: e.position_id,
        org_department_id: 'dept-x',
        sigur_employee_id: null,
      })),
      schedulesMap: new Map(emps.map(e => [e.id, schedule])),
      dailySchedulesMap: new Map(emps.map(e => [e.id, new Map([['2026-04-01', schedule]])])),
      calendarMonth: null,
      entries: [],
      dataMap: new Map(emps.map(e => [
        e.id,
        new Map([['2026-04-01', { status: 'work', hours: 8, corrected: false }]]),
      ])),
      objectEntries: emps.flatMap(e => e.objects.map(objectId => ({
        adjustment_id: null,
        employee_id: e.id,
        work_date: '2026-04-01',
        object_key: objectId,
        object_id: objectId,
        object_name: objectNames[objectId],
        hours_worked: 8,
        display_hours_worked: 8,
        base_hours_worked: 8,
        is_correction: false,
      }))),
      skudMap: new Map(),
      posMap,
      year: 2026,
      mon: 4,
      daysInMonth: 30,
      exportHalf: 'FULL',
      exportDays: [1],
      showActualHours: false,
    };
  };

  it('однофамильцы в одном отделе не схлопываются и получают свою должность', async () => {
    const dept = makeDeptWithEmployees(
      [
        { id: 11, full_name: 'Уринов Улугбек Уринович', position_id: 'p1', objects: ['obj-a'] },
        { id: 12, full_name: 'Уринов Улугбек Уринович', position_id: 'p2', objects: ['obj-b'] },
      ],
      new Map([['p1', 'Каменщик'], ['p2', 'Электромонтажник']]),
    );

    const ws = (await buildUnified1CWorkbook(4, 2026, [dept])).getWorksheet(1)!;
    const rows: Array<{ fio: string; address: string; position: string }> = [];
    for (let r = ONE_C_DATA_START_ROW; r <= ws.rowCount; r++) {
      const fio = ws.getCell(r, COL_FIO).value;
      if (typeof fio !== 'string' || !fio.trim()) continue;
      rows.push({
        fio,
        address: String(ws.getCell(r, COL_ADDRESS).value ?? ''),
        position: String(ws.getCell(r, COL_POSITION).value ?? ''),
      });
    }

    expect(rows).toHaveLength(2);
    expect(rows.map(r => r.address).sort()).toEqual(['ЖК Сад 69', 'Склад 7']);
    const byAddress = new Map(rows.map(r => [r.address, r.position]));
    expect(byAddress.get('ЖК Сад 69')).toBe('Каменщик');
    expect(byAddress.get('Склад 7')).toBe('Электромонтажник');
  });

  it('несколько объектов одного сотрудника дают несколько строк (seenEmployeeIds их не режет)', async () => {
    const dept = makeDeptWithEmployees(
      [{ id: 11, full_name: 'Иван Иванов', position_id: 'p1', objects: ['obj-a', 'obj-b'] }],
      new Map([['p1', 'Каменщик']]),
    );

    const ws = (await buildUnified1CWorkbook(4, 2026, [dept])).getWorksheet(1)!;
    const addresses: string[] = [];
    for (let r = ONE_C_DATA_START_ROW; r <= ws.rowCount; r++) {
      const fio = ws.getCell(r, COL_FIO).value;
      if (typeof fio !== 'string' || !fio.trim()) continue;
      addresses.push(String(ws.getCell(r, COL_ADDRESS).value ?? ''));
    }

    expect(addresses.sort()).toEqual(['ЖК Сад 69', 'Склад 7']);
  });
});

// Дни, существующие ТОЛЬКО как объектная корректировка (нет прохода СКУД). После включения
// синтеза в экспортном слое они приходят в dataMap и обязаны попадать в файл 1С — в том числе
// в агрегированных режимах, где строка строится ИСКЛЮЧИТЕЛЬНО из dataMap.
describe('buildUnified1CWorkbook — object-only день (суббота без прохода СКУД)', () => {
  // 04.04.2026 — суббота; график 5/2, поэтому норма дня 0 и часы не режутся под неё.
  const SATURDAY = '2026-04-04';
  const SATURDAY_DAY = 4;
  const COL_SATURDAY = COL_DAY1 + SATURDAY_DAY - 1;

  const makeObjectOnlyDept = (
    employeeId: number,
    fullName: string,
    withObjectEntry: boolean,
  ): IDepartmentTimesheetData => {
    const schedule = makeSchedule();
    return {
      departmentName: 'Отдел табельного учёта',
      departmentId: 'dept-ta',
      isBrigade: false,
      employees: [{
        id: employeeId,
        full_name: fullName,
        position_id: null,
        org_department_id: 'dept-ta',
        sigur_employee_id: null,
      }],
      schedulesMap: new Map([[employeeId, schedule]]),
      dailySchedulesMap: new Map([[employeeId, new Map([[SATURDAY, schedule]])]]),
      calendarMonth: null,
      entries: [],
      // Синтезированный день: свои часы, явная правка, статус согласования уже учтён фильтром.
      dataMap: new Map([[employeeId, new Map([[SATURDAY, {
        status: 'work', hours: 8, corrected: true, hoursOverridden: true, hoursDropped: false,
      }]])]]),
      objectEntries: withObjectEntry ? [{
        adjustment_id: 1090038,
        employee_id: employeeId,
        work_date: SATURDAY,
        object_key: 'obj-wave',
        object_id: 'obj-wave',
        object_name: 'ЖК Wave',
        hours_worked: 8,
        display_hours_worked: 8,
        base_hours_worked: 8,
        is_correction: true,
      }] : [],
      skudMap: new Map(),
      posMap: new Map(),
      year: 2026,
      mon: 4,
      daysInMonth: 30,
      exportHalf: 'FULL',
      exportDays: [SATURDAY_DAY],
      showActualHours: false,
    } as unknown as IDepartmentTimesheetData;
  };

  const readRows = (ws: ExcelJS.Worksheet) => {
    const rows: Array<{ fio: string; address: string; total: unknown; days: unknown; saturday: unknown }> = [];
    for (let r = ONE_C_DATA_START_ROW; r <= ws.rowCount; r++) {
      const fio = ws.getCell(r, COL_FIO).value;
      if (typeof fio !== 'string' || !fio.trim()) continue;
      rows.push({
        fio,
        address: String(ws.getCell(r, COL_ADDRESS).value ?? ''),
        total: ws.getCell(r, COL_TOTAL).value,
        days: ws.getCell(r, COL_DAYS).value,
        saturday: ws.getCell(r, COL_SATURDAY).value,
      });
    }
    return rows;
  };

  const mockModes = (rows: Array<Record<string, unknown>>) => {
    queryMock.mockReset();
    queryMock.mockImplementation((sql: string) => {
      if (isModeQuery(sql)) return Promise.resolve(rows);
      if (sql.includes('FROM skud_objects')) {
        return Promise.resolve([{ id: 'obj-wave', alt_name: null, name: 'ЖК Wave' }]);
      }
      return Promise.resolve([]);
    });
  };

  it('режим «объект»: часы субботы попадают в строку и в колонку «Дни»', async () => {
    mockModes([modeRow(8926, { emp_mode: 'object', emp_object_id: 'obj-wave' })]);
    const dept = makeObjectOnlyDept(8926, 'Алесина Светлана Михайловна', true);

    const ws = (await buildUnified1CWorkbook(4, 2026, [dept])).getWorksheet(1)!;
    const rows = readRows(ws);

    expect(rows).toHaveLength(1);
    expect(rows[0].saturday).toBe(8);
    expect(rows[0].total).toBe(8);
    expect(rows[0].days).toBe(1);
    expect(rows[0].address).toBe('ЖК Wave');
  });

  it('режим «текущая деятельность»: тот же день с адресом «Текущая деятельность»', async () => {
    mockModes([modeRow(8926, { dept_current_activity: true })]);
    const dept = makeObjectOnlyDept(8926, 'Алесина Светлана Михайловна', true);

    const ws = (await buildUnified1CWorkbook(4, 2026, [dept])).getWorksheet(1)!;
    const rows = readRows(ws);

    expect(rows).toHaveLength(1);
    expect(rows[0].saturday).toBe(8);
    expect(rows[0].total).toBe(8);
    expect(rows[0].address).toBe('Текущая деятельность');
  });

  it('режим skud: день есть и в dataMap, и в objectEntries → ровно одна строка, часы не задваиваются', async () => {
    mockModes([modeRow(8926)]);
    const dept = makeObjectOnlyDept(8926, 'Алесина Светлана Михайловна', true);

    const ws = (await buildUnified1CWorkbook(4, 2026, [dept])).getWorksheet(1)!;
    const rows = readRows(ws);

    expect(rows).toHaveLength(1);
    expect(rows[0].saturday).toBe(8);
    expect(rows[0].total).toBe(8);
    expect(rows[0].address).toBe('ЖК Wave');
  });

  it('строка с единственным object-only днём не выбрасывается как пустая', async () => {
    mockModes([modeRow(8926, { emp_mode: 'object', emp_object_id: 'obj-wave' })]);
    // Даже без объектной записи агрегированная строка держится на dataMap.
    const dept = makeObjectOnlyDept(8926, 'Алесина Светлана Михайловна', false);

    const ws = (await buildUnified1CWorkbook(4, 2026, [dept])).getWorksheet(1)!;
    expect(readRows(ws)).toHaveLength(1);
  });
});

// С 01.10.2026 строка по объекту следует фильтру выходных и без корректировки.
describe('buildUnified1CRows — строки по объектам и фильтр выходных', () => {
  const SUNDAY = '2026-10-11';
  const MONDAY = '2026-10-12';
  const TUESDAY = '2026-10-13';
  const OLD_SUNDAY = '2026-09-13';

  interface ITestDay {
    status?: string;
    hours: number;
    corrected?: boolean;
    dropped?: boolean;
  }

  const makeData = (
    days: Record<string, ITestDay>,
    objectHours: Array<{ date: string; object: string; hours: number }>,
  ): IDepartmentTimesheetData => {
    const dates = Object.keys(days);
    const [year, mon] = dates[0].split('-').map(Number);
    const daysInMonth = new Date(year, mon, 0).getDate();
    const schedule = makeSchedule();
    return {
      departmentName: 'Отдел',
      departmentId: 'dept-1',
      isBrigade: false,
      employees: [{
        id: 1,
        full_name: 'Тестов Т.',
        position_id: null,
        org_department_id: 'dept-1',
        sigur_employee_id: null,
      }],
      schedulesMap: new Map([[1, schedule]]),
      dailySchedulesMap: new Map([[1, new Map(dates.map(date => [date, schedule] as const))]]),
      calendarMonth: null,
      entries: [],
      dataMap: new Map([[1, new Map(dates.map(date => {
        const day = days[date];
        return [date, {
          status: day.status ?? 'work',
          hours: day.dropped ? 0 : day.hours,
          corrected: Boolean(day.corrected),
          hoursDropped: Boolean(day.dropped),
        }] as const;
      }))]]),
      objectEntries: objectHours.map(item => ({
        adjustment_id: null,
        employee_id: 1,
        work_date: item.date,
        object_key: item.object,
        object_id: item.object,
        object_name: item.object,
        hours_worked: item.hours,
        display_hours_worked: item.hours,
        base_hours_worked: item.hours,
        is_correction: false,
      })),
      skudMap: new Map(),
      posMap: new Map(),
      year,
      mon,
      daysInMonth,
      exportHalf: 'FULL',
      exportDays: Array.from({ length: daysInMonth }, (_, index) => index + 1),
      showActualHours: true,
    };
  };

  beforeEach(() => {
    queryMock.mockReset();
    queryMock.mockImplementation((sql: string) => {
      if (isModeQuery(sql)) return Promise.resolve([modeRow(1)]);
      if (sql.includes('FROM skud_objects')) {
        return Promise.resolve([
          { id: 'obj-a', alt_name: null, name: 'ЖК Сад 69' },
          { id: 'obj-b', alt_name: null, name: 'Склад 7' },
        ]);
      }
      return Promise.resolve([]);
    });
  });

  it('строка только с лишним выходным не выводится, общей строки без адреса вместо неё нет', async () => {
    const data = makeData(
      { [SUNDAY]: { hours: 10, dropped: true }, [MONDAY]: { hours: 8 } },
      [{ date: SUNDAY, object: 'obj-a', hours: 10 }],
    );

    const rows = await buildUnified1CRows([data]);

    expect(rows).toEqual([]);
  });

  // «Экспорт» табеля: у уволенного в периоде (и назначенного на увольнение) строка есть всегда.
  it('ensureRowEmployeeIds: строки не осталось после фильтров — одна пустая строка с ФИО и отделом', async () => {
    const data = makeData(
      { [SUNDAY]: { hours: 10, dropped: true }, [MONDAY]: { hours: 8 } },
      [{ date: SUNDAY, object: 'obj-a', hours: 10 }],
    );

    const rows = await buildUnified1CRows([data], 'all', null, { ensureRowEmployeeIds: new Set([1]) });

    expect(rows).toHaveLength(1);
    expect(rows[0].oneCRow.employeeId).toBe(1);
    expect(rows[0].oneCRow.fullName).toBe('Тестов Т.');
    expect(rows[0].oneCRow.totalHours).toBe(0);
    expect(rows[0].oneCRow.dayValues.size).toBe(0);
    expect(rows[0].departmentName).toBe('Отдел');
    expect(rows[0].objectAddress).toBe('');
  });

  it('ensureRowEmployeeIds: есть строки по двум объектам — пустая не добавляется, часы не задваиваются', async () => {
    const data = makeData(
      { [MONDAY]: { hours: 8 }, [TUESDAY]: { hours: 8 } },
      [
        { date: MONDAY, object: 'obj-a', hours: 8 },
        { date: TUESDAY, object: 'obj-b', hours: 8 },
      ],
    );

    const plain = await buildUnified1CRows([data]);
    const ensured = await buildUnified1CRows([data], 'all', null, { ensureRowEmployeeIds: new Set([1]) });

    expect(ensured).toHaveLength(2);
    expect(ensured.map(row => row.oneCRow.totalHours)).toEqual(plain.map(row => row.oneCRow.totalHours));
    expect(ensured.map(row => row.objectAddress)).toEqual(plain.map(row => row.objectAddress));
  });

  it('ensureRowEmployeeIds не касается остальных: пустой сотрудник вне набора строки не получает', async () => {
    const data = makeData(
      { [SUNDAY]: { hours: 10, dropped: true }, [MONDAY]: { hours: 8 } },
      [{ date: SUNDAY, object: 'obj-a', hours: 10 }],
    );

    const rows = await buildUnified1CRows([data], 'all', null, { ensureRowEmployeeIds: new Set([999]) });

    expect(rows).toEqual([]);
  });

  it('журнал: удалённая строка не записана как выгруженная, кандидат получает no_row', async () => {
    const data = makeData(
      { [SUNDAY]: { hours: 10, dropped: true } },
      [{ date: SUNDAY, object: 'obj-a', hours: 10 }],
    );

    const rows = await buildUnified1CRows([data]);
    const [logged] = classifyDepartmentCandidates({
      candidates: [{
        employeeId: 1,
        departmentId: 'dept-1',
        source: 'assignment',
        notArchived: true,
        firedEligible: true,
        notExcluded: true,
      }],
      memberByEmp: new Map<number, string | null>([[1, 'dept-1']]),
      bucketedEmployeeIds: new Set([1]),
      roster: { ineligibleIds: [], zeroActivityIds: [] },
      dataEmployeeIds: new Set(data.employees.map(employee => employee.id)),
      rowEmployeeIds: new Set(rows.map(row => row.oneCRow.employeeId)),
    });

    expect(serializeUnifiedRowsForLog(rows)).toEqual([]);
    expect(logged.drop_stage).toBe('no_row');
  });

  it('пропадает только опустевшая строка, строка другого объекта остаётся', async () => {
    const rows = await buildUnified1CRows([makeData(
      { [SUNDAY]: { hours: 10, dropped: true }, [MONDAY]: { hours: 8 } },
      [{ date: SUNDAY, object: 'obj-a', hours: 10 }, { date: MONDAY, object: 'obj-b', hours: 8 }],
    )]);

    expect(rows.map(row => row.objectId)).toEqual(['obj-b']);
    expect(rows[0].oneCRow.totalHours).toBe(8);
  });

  it('два объекта: лишний день пропадает в обеих строках, рабочий день остаётся', async () => {
    const rows = await buildUnified1CRows([makeData(
      { [SUNDAY]: { hours: 10, dropped: true }, [MONDAY]: { hours: 8 } },
      [
        { date: SUNDAY, object: 'obj-a', hours: 5 },
        { date: SUNDAY, object: 'obj-b', hours: 5 },
        { date: MONDAY, object: 'obj-a', hours: 4 },
        { date: MONDAY, object: 'obj-b', hours: 4 },
      ],
    )]);

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.oneCRow.dayValues.get(11)?.hours ?? 0).toBe(0);
      expect(row.oneCRow.totalHours).toBe(4);
      expect(row.oneCRow.workedDays).toBe(1);
    }
  });

  it('строка с буквой отпуска остаётся', async () => {
    const rows = await buildUnified1CRows([makeData(
      { [SUNDAY]: { hours: 10, dropped: true }, [TUESDAY]: { status: 'vacation', hours: 0 } },
      [{ date: SUNDAY, object: 'obj-a', hours: 10 }],
    )]);

    expect(rows).toHaveLength(1);
    expect(rows[0].objectId).toBe('obj-a');
    expect(rows[0].oneCRow.dayValues.get(13)?.label).toBe('От');
  });

  it('строка с одними «Н» остаётся пустой, как и раньше', async () => {
    const rows = await buildUnified1CRows([makeData(
      { [SUNDAY]: { hours: 10, dropped: true }, [TUESDAY]: { status: 'absent', hours: 0 } },
      [{ date: SUNDAY, object: 'obj-a', hours: 10 }],
    )]);

    expect(rows).toHaveLength(1);
    expect(rows[0].oneCRow.dayValues.get(13)).toBeUndefined();
  });

  it('пустая строка от округления не трогается', async () => {
    const rows = await buildUnified1CRows([makeData(
      { [MONDAY]: { hours: 0.3 } },
      [{ date: MONDAY, object: 'obj-a', hours: 0.3 }],
    )]);

    expect(rows).toHaveLength(1);
    expect(rows[0].oneCRow.totalHours).toBe(0);
  });

  it('несогласованная правка с 01.10.2026 тоже не оставляет пустой строки', async () => {
    const rows = await buildUnified1CRows([makeData(
      { [SUNDAY]: { hours: 10, corrected: true, dropped: true } },
      [{ date: SUNDAY, object: 'obj-a', hours: 10 }],
    )]);

    expect(rows).toEqual([]);
  });

  it('месяц до 01.10.2026: день без корректировки в файле (не выше смены), пустая строка с корректировкой на месте', async () => {
    const raw = await buildUnified1CRows([makeData(
      { [OLD_SUNDAY]: { hours: 10, dropped: true } },
      [{ date: OLD_SUNDAY, object: 'obj-a', hours: 10 }],
    )]);
    const corrected = await buildUnified1CRows([makeData(
      { [OLD_SUNDAY]: { hours: 10, corrected: true, dropped: true } },
      [{ date: OLD_SUNDAY, object: 'obj-a', hours: 10 }],
    )]);

    expect(raw).toHaveLength(1);
    // Смена графика 8 ч: больше графика день в файл 1С не даёт (решение 01.12.2026).
    expect(raw[0].oneCRow.dayValues.get(13)?.hours).toBe(8);
    expect(corrected).toHaveLength(1);
    expect(corrected[0].oneCRow.totalHours).toBe(0);
  });
});
